'use strict'

const EventEmitter = require('events');
const {
	addressTopic,
	normalizeAddress,
	topicAddress,
} = require('./address-store');

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

class BlockMonitor extends EventEmitter {
	constructor(options) {
		super();
		this.rpc = options.rpc;
		this.addressStore = options.addressStore;
		this.onAlert = options.onAlert || (() => {});
		this.postEveryBlock = Boolean(options.postEveryBlock);
		this.maxCatchupBlocks = options.maxCatchupBlocks || 50;
		this.catchupMode = options.catchupMode || 'skip';
		this.chainId = null;
		this.latest = options.initialLatest || null;
		this.subscriptionId = null;
		this.initializing = false;
		this.bufferedHeaders = [];
		this.queue = Promise.resolve();
		this.pollPending = false;
		this.connectionGeneration = 0;
		this.started = false;
	}

	start() {
		if (this.started)
			return;
		this.started = true;
		this.rpc.on('connected', () => this._initializeConnection());
		this.rpc.on('subscription', payload => this._handleSubscription(payload));
		this.rpc.on('warning', err => this.emit('warning', err));
		this.rpc.on('reconnecting', ({delay}) => {
			this.emit('warning', new Error(`Ethereum WebSocket reconnecting in ${delay}ms.`));
		});
		this.rpc.start();
	}

	stop() {
		this.started = false;
		this.rpc.stop();
	}

	status() {
		return {
			connected: this.rpc.isConnected(),
			chainId: this.chainId,
			latestBlock: this.latest ? this.latest.number : null,
			latestHash: this.latest ? this.latest.hash : null,
			postEveryBlock: this.postEveryBlock,
			watchAddresses: this.addressStore.list(),
		};
	}

	setPostEveryBlock(enabled) {
		this.postEveryBlock = Boolean(enabled);
		return this.postEveryBlock;
	}

	pollLatest() {
		if (!this.started || !this.rpc.isConnected())
			return Promise.resolve(false);
		if (this.pollPending)
			return Promise.resolve(false);
		this.pollPending = true;
		let processed = false;
		return this._enqueue(async () => {
			const block = await this.rpc.request('eth_getBlockByNumber', ['latest', true]);
			if (block) {
				await this._processBlock(block);
				processed = true;
			}
		}).then(() => {
			this.pollPending = false;
			return processed;
		}, err => {
			this.pollPending = false;
			throw err;
		});
	}

	async getBlock(reference='latest') {
		let block;
		if (/^0x[a-f0-9]{64}$/i.test(reference))
			block = await this.rpc.request('eth_getBlockByHash', [reference, true]);
		else
			block = await this.rpc.request('eth_getBlockByNumber', [normalizeBlockReference(reference), true]);
		if (!block)
			throw new Error(`Block not found: ${reference}`);
		return summarizeBlock(block);
	}

	async getTransaction(hash) {
		if (!/^0x[a-f0-9]{64}$/i.test(hash))
			throw new Error(`Invalid transaction hash: ${hash}`);
		const [transaction, receipt, latestHex] = await Promise.all([
			this.rpc.request('eth_getTransactionByHash', [hash]),
			this.rpc.request('eth_getTransactionReceipt', [hash]),
			this.rpc.request('eth_blockNumber'),
		]);
		if (!transaction)
			throw new Error(`Transaction not found: ${hash}`);
		const latestNumber = hexToNumber(latestHex);
		const blockNumber = transaction.blockNumber === null ? null : hexToNumber(transaction.blockNumber);
		return {
			hash: transaction.hash,
			from: transaction.from,
			to: transaction.to,
			value: hexToDecimal(transaction.value),
			blockNumber,
			confirmations: blockNumber === null ? 0 : Math.max(latestNumber - blockNumber + 1, 0),
			status: receipt ? receipt.status : null,
		};
	}

	async _initializeConnection() {
		const generation = ++this.connectionGeneration;
		this.initializing = true;
		this.bufferedHeaders = [];
		this.subscriptionId = null;
		try {
			const chainId = await this.rpc.request('eth_chainId');
			const subscriptionId = await this.rpc.request('eth_subscribe', ['newHeads']);
			this.chainId = hexToNumber(chainId);
			this.subscriptionId = subscriptionId;
			const latest = await this.rpc.request('eth_getBlockByNumber', ['latest', true]);
			if (generation !== this.connectionGeneration)
				return;
			if (latest)
				this._enqueueBlock(latest);
			const buffered = this.bufferedHeaders.slice();
			this.bufferedHeaders = [];
			this.initializing = false;
			for (const header of buffered)
				this._enqueueHeader(header);
			this.emit('ready', this.status());
		} catch (err) {
			this.initializing = false;
			this.emit('warning', err);
		}
	}

	_handleSubscription(payload) {
		if (payload.subscription !== this.subscriptionId || !payload.result)
			return;
		if (this.initializing) {
			this.bufferedHeaders.push(payload.result);
			return;
		}
		this._enqueueHeader(payload.result);
	}

	_enqueueHeader(header) {
		this._enqueue(async () => {
			const block = await this.rpc.request('eth_getBlockByHash', [header.hash, true]);
			if (block)
				await this._processBlock(block);
		});
	}

	_enqueueBlock(block) {
		this._enqueue(() => this._processBlock(block));
	}

	_enqueue(task) {
		this.queue = this.queue
			.then(task)
			.catch(err => {
				this.emit('warning', err);
				return this._alert(`:warning: Ethereum monitor error: ${err.message}`);
			});
		return this.queue;
	}

	async _processBlock(block) {
		const number = hexToNumber(block.number);
		if (this.latest && block.hash === this.latest.hash)
			return;

		if (this.latest && number > this.latest.number + 1) {
			const missing = number - this.latest.number - 1;
			if (missing > this.maxCatchupBlocks) {
				if (this.catchupMode === 'batch') {
					const batchEnd = this.latest.number + this.maxCatchupBlocks;
					await this._alert(`:hourglass_flowing_sand: Ethereum monitor is catching up through block #${batchEnd}; ${missing - this.maxCatchupBlocks} blocks remain before the latest block.`);
					for (let current = this.latest.number + 1; current <= batchEnd; current++) {
						const catchup = await this.rpc.request('eth_getBlockByNumber', [numberToHex(current), true]);
						if (catchup)
							await this._acceptBlock(catchup);
					}
					return;
				}
				await this._alert(`:warning: Ethereum monitor skipped ${missing} blocks; catch-up limit is ${this.maxCatchupBlocks}.`);
			} else {
				for (let current = this.latest.number + 1; current < number; current++) {
					const catchup = await this.rpc.request('eth_getBlockByNumber', [numberToHex(current), true]);
					if (catchup)
						await this._acceptBlock(catchup);
				}
			}
		}

		if (this.latest && number <= this.latest.number && block.hash !== this.latest.hash) {
			await this._alert(`:warning: Chain reorganization detected at block #${number}. New hash: ${shortHash(block.hash)}`);
		}
		await this._acceptBlock(block);
	}

	async _acceptBlock(block) {
		const number = hexToNumber(block.number);
		if (this.latest && number === this.latest.number + 1 && block.parentHash !== this.latest.hash) {
			await this._alert(`:warning: Chain reorganization detected between blocks #${this.latest.number} and #${number}.`);
		}

		const activities = await this._findActivities(block);
		this.latest = {number, hash: block.hash};
		if (activities.length) {
			const lines = activities.map(activity => `• ${formatActivity(activity)}`);
			await this._alert(`*Ethereum activity — block #${number}*\n${lines.join('\n')}`);
		} else if (this.postEveryBlock) {
			await this._alert(formatBlockSummary(summarizeBlock(block)));
		}
		this.emit('block', {number, hash: block.hash, activities});
	}

	async _findActivities(block) {
		const watched = new Set(this.addressStore.list());
		if (!watched.size)
			return [];
		const activities = [];
		for (const transaction of block.transactions || []) {
			const from = transaction.from ? normalizeAddress(transaction.from) : null;
			const to = transaction.to ? normalizeAddress(transaction.to) : null;
			if (from && watched.has(from)) {
				activities.push({
					type: 'native', direction: 'out', hash: transaction.hash,
					from, to, amount: hexToDecimal(transaction.value),
				});
			} else if (to && watched.has(to)) {
				activities.push({
					type: 'native', direction: 'in', hash: transaction.hash,
					from, to, amount: hexToDecimal(transaction.value),
				});
			}
		}

		const logs = await this._findTransferLogs(block.number, Array.from(watched));
		for (const log of logs) {
			const from = topicAddress(log.topics[1]);
			const to = topicAddress(log.topics[2]);
			if (!from || !to)
				continue;
			activities.push({
				type: 'erc20',
				direction: watched.has(to) ? 'in' : 'out',
				hash: log.transactionHash,
				logIndex: log.logIndex,
				from,
				to,
				token: normalizeAddress(log.address),
				amount: hexToDecimal(log.data),
			});
		}
		return activities;
	}

	async _findTransferLogs(blockNumber, addresses) {
		const found = new Map();
		for (const group of chunk(addresses.map(addressTopic), 50)) {
			const [outgoing, incoming] = await Promise.all([
				this.rpc.request('eth_getLogs', [{
					fromBlock: blockNumber,
					toBlock: blockNumber,
					topics: [TRANSFER_TOPIC, group],
				}]),
				this.rpc.request('eth_getLogs', [{
					fromBlock: blockNumber,
					toBlock: blockNumber,
					topics: [TRANSFER_TOPIC, null, group],
				}]),
			]);
			for (const log of outgoing.concat(incoming))
				found.set(`${log.transactionHash}:${log.logIndex}`, log);
		}
		return Array.from(found.values());
	}

	_alert(message) {
		return Promise.resolve(this.onAlert(message)).catch(err => this.emit('warning', err));
	}
}

function summarizeBlock(block) {
	return {
		number: hexToNumber(block.number),
		hash: block.hash,
		parentHash: block.parentHash,
		timestamp: new Date(hexToNumber(block.timestamp) * 1000).toISOString(),
		transactions: (block.transactions || []).length,
		gasUsed: hexToDecimal(block.gasUsed),
		gasLimit: hexToDecimal(block.gasLimit),
	};
}

function formatBlockSummary(block) {
	return `*Ethereum block #${block.number}* — ${block.transactions} transactions, gas ${block.gasUsed}/${block.gasLimit}\nHash: \`${block.hash}\``;
}

function formatActivity(activity) {
	const label = activity.type === 'erc20' ? 'ERC-20' : 'Native';
	const direction = activity.direction === 'in' ? 'incoming' : 'outgoing';
	const token = activity.token ? ` token \`${activity.token}\`` : '';
	return `*${label} ${direction}*${token}: \`${activity.from}\` → \`${activity.to || 'contract creation'}\`, amount ${activity.amount} raw units — tx \`${activity.hash}\``;
}

function normalizeBlockReference(reference) {
	if (['latest', 'earliest', 'pending', 'safe', 'finalized'].includes(reference))
		return reference;
	if (/^0x[a-f0-9]+$/i.test(reference))
		return reference.toLowerCase();
	if (/^\d+$/.test(reference))
		return numberToHex(Number.parseInt(reference, 10));
	throw new Error(`Invalid block reference: ${reference}`);
}

function numberToHex(value) {
	return `0x${value.toString(16)}`;
}

function hexToNumber(value) {
	return Number.parseInt(value, 16);
}

function hexToDecimal(value) {
	if (!value)
		return '0';
	return BigInt(value).toString(10);
}

function shortHash(value) {
	return value ? `${value.slice(0, 10)}…${value.slice(-8)}` : 'unknown';
}

function chunk(values, size) {
	const result = [];
	for (let index = 0; index < values.length; index += size)
		result.push(values.slice(index, index + size));
	return result;
}

module.exports = {
	BlockMonitor,
	TRANSFER_TOPIC,
	formatActivity,
	formatBlockSummary,
	hexToDecimal,
	normalizeBlockReference,
	summarizeBlock,
};

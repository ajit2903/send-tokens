'use strict'

const crypto = require('crypto');
const {normalizeAddress} = require('./address-store');

const HASH_PATTERN = /^0x[a-f0-9]{64}$/i;
const DEFAULT_PLAN_TTL_MS = 5 * 60 * 1000;
const MINIMUM_PRIORITY_FEE = 1000000000n;

class TransactionControl {
	constructor(options) {
		this.rpc = options.rpc;
		this.enabled = Boolean(options.enabled);
		this.from = options.from ? normalizeAddress(options.from) : null;
		this.allowedActors = new Set((options.allowedSlackUsers || []).concat(options.allowedActors || []));
		this.planTtlMs = options.planTtlMs || DEFAULT_PLAN_TTL_MS;
		this.now = options.now || Date.now;
		this.randomBytes = options.randomBytes || crypto.randomBytes;
		this.plans = new Map();
	}

	status() {
		return {
			enabled: this.enabled,
			from: this.from,
			allowedActors: this.allowedActors.size,
		};
	}

	async inspect(hash, context={}) {
		const details = await this.getDetails(hash, context);
		return transactionPanel(details.transaction, details.controls);
	}

	async getDetails(hash, context={}) {
		const transaction = await this._getTransaction(hash);
		if (transaction.blockNumber !== null) {
			const [receipt, latest] = await Promise.all([
				this.rpc.request('eth_getTransactionReceipt', [hash]),
				this.rpc.request('eth_blockNumber'),
			]);
			transaction.status = receipt && receipt.status;
			transaction.confirmations = (hexToBigInt(latest) - hexToBigInt(transaction.blockNumber) + 1n).toString(10);
		} else {
			transaction.confirmations = '0';
		}
		const owned = this.from === normalizeAddress(transaction.from);
		return {
			transaction,
			controls: {
				controllable: this.enabled && transaction.blockNumber === null && owned && this._isAuthorized(context),
				enabled: this.enabled,
				owned,
			},
		};
	}

	async prepare(action, hash, context={}, replacement={}) {
		return confirmationPanel(await this.createPlan(action, hash, context, replacement));
	}

	async createPlan(action, hash, context={}, replacement={}) {
		this._assertEnabledAndAuthorized(context);
		await this._assertSignerAvailable();
		const original = await this._getOwnedPendingTransaction(hash);
		const transaction = await this._buildReplacement(action, original, replacement);
		await this._simulate(transaction);
		const plan = {
			id: this.randomBytes(12).toString('hex'),
			action,
			actorId: actorId(context),
			channelId: context.channelId,
			originalHash: original.hash,
			originalNonce: original.nonce,
			transaction,
			createdAt: this.now(),
			expiresAt: this.now() + this.planTtlMs,
		};
		this._purgeExpired();
		this.plans.set(plan.id, plan);
		return plan;
	}

	async confirm(planId, context={}) {
		const result = await this.broadcast(planId, context);
		return broadcastPanel(result.plan, result.hash);
	}

	async broadcast(planId, context={}) {
		this._assertEnabledAndAuthorized(context);
		this._purgeExpired();
		const plan = this.plans.get(planId);
		if (!plan)
			throw new Error('Transaction plan is missing or expired. Inspect the transaction and create a new plan.');
		if (plan.actorId !== actorId(context))
			throw new Error('Only the operator who created this plan can confirm it.');
		if (plan.channelId && plan.channelId !== context.channelId)
			throw new Error('Confirm this transaction plan in the Slack channel where it was created.');
		if (plan.confirming)
			throw new Error('This transaction plan is already being confirmed.');
		plan.confirming = true;

		try {
			await this._assertSignerAvailable();
			const original = await this._getOwnedPendingTransaction(plan.originalHash);
			if (original.nonce !== plan.originalNonce)
				throw new Error('Transaction nonce changed. Create a new replacement plan.');
			await this._assertNonceAvailable(original);
			await this._simulate(plan.transaction);

			this.plans.delete(plan.id);
			const hash = await this.rpc.request('eth_sendTransaction', [plan.transaction]);
			if (!HASH_PATTERN.test(hash || ''))
				throw new Error('Signer RPC returned an invalid transaction hash. Verify the RPC account configuration.');
			return {plan, hash};
		} catch (err) {
			if (this.plans.has(plan.id))
				plan.confirming = false;
			throw err;
		}
	}

	discard(planId, context={}) {
		this._assertEnabledAndAuthorized(context);
		const plan = this.plans.get(planId);
		if (!plan)
			return {text: 'Transaction plan was already removed or expired.'};
		if (plan.actorId !== actorId(context))
			throw new Error('Only the operator who created this plan can discard it.');
		this.plans.delete(planId);
		return {text: `Discarded ${actionLabel(plan.action).toLowerCase()} plan for \`${plan.originalHash}\`.`};
	}

	rerouteModal(hash, channelId) {
		if (!HASH_PATTERN.test(hash || ''))
			throw new Error(`Invalid transaction hash: ${hash}`);
		return {
			type: 'modal',
			callback_id: 'tx_control_reroute_submit',
			private_metadata: JSON.stringify({hash, channelId}),
			title: {type: 'plain_text', text: 'Reroute transaction'},
			submit: {type: 'plain_text', text: 'Review plan'},
			close: {type: 'plain_text', text: 'Cancel'},
			blocks: [
				{
					type: 'section',
					text: {type: 'mrkdwn', text: 'This creates a pending replacement with the *same nonce*. It does not modify a mined transaction.'},
				},
				{
					type: 'input',
					block_id: 'destination',
					label: {type: 'plain_text', text: 'New destination'},
					element: {type: 'plain_text_input', action_id: 'address', placeholder: {type: 'plain_text', text: '0x…'}},
				},
				{
					type: 'input',
					block_id: 'value',
					label: {type: 'plain_text', text: 'Value in wei'},
					element: {type: 'plain_text_input', action_id: 'wei', initial_value: '0'},
				},
			],
		};
	}

	assertAuthorized(context) {
		this._assertEnabledAndAuthorized(context);
	}

	async _buildReplacement(action, original, replacement) {
		const fees = await this._replacementFees(original);
		let transaction;
		if (action === 'speedup') {
			transaction = copyTransaction(original);
		} else if (action === 'cancel') {
			transaction = {
				from: this.from,
				to: this.from,
				value: '0x0',
				input: '0x',
				nonce: original.nonce,
			};
		} else if (action === 'reroute') {
			transaction = {
				from: this.from,
				to: normalizeAddress(replacement.to),
				value: decimalToHex(replacement.value),
				input: '0x',
				nonce: original.nonce,
			};
		} else {
			throw new Error(`Unsupported transaction action: ${action}`);
		}

		Object.assign(transaction, fees);
		transaction.gas = await this.rpc.request('eth_estimateGas', [simulationTransaction(transaction)]);
		return transaction;
	}

	async _replacementFees(original) {
		if (original.maxFeePerGas || original.maxPriorityFeePerGas || original.type === '0x2') {
			const [latest, suggestedPriority] = await Promise.all([
				this.rpc.request('eth_getBlockByNumber', ['latest', false]),
				this.rpc.request('eth_maxPriorityFeePerGas').catch(() => null),
			]);
			const oldPriority = hexToBigInt(original.maxPriorityFeePerGas || '0x0');
			const priority = bump(maxBigInt(oldPriority, hexToBigInt(suggestedPriority || '0x0'), MINIMUM_PRIORITY_FEE));
			const baseFee = hexToBigInt(latest && latest.baseFeePerGas || '0x0');
			const oldMaximum = hexToBigInt(original.maxFeePerGas || original.gasPrice || '0x0');
			const maximum = maxBigInt(bump(oldMaximum), baseFee * 2n + priority);
			return {
				maxFeePerGas: bigIntToHex(maximum),
				maxPriorityFeePerGas: bigIntToHex(priority),
			};
		}

		const suggested = await this.rpc.request('eth_gasPrice');
		return {
			gasPrice: bigIntToHex(maxBigInt(bump(hexToBigInt(original.gasPrice)), bump(hexToBigInt(suggested)))),
		};
	}

	async _simulate(transaction) {
		await this.rpc.request('eth_call', [simulationTransaction(transaction), 'latest']);
	}

	async _getOwnedPendingTransaction(hash) {
		const transaction = await this._getTransaction(hash);
		if (transaction.blockNumber !== null)
			throw new Error('Only pending transactions can be replaced. Mined transactions are immutable.');
		if (normalizeAddress(transaction.from) !== this.from)
			throw new Error(`The configured signer does not own this transaction. Expected sender ${this.from}.`);
		await this._assertNonceAvailable(transaction);
		return transaction;
	}

	async _assertNonceAvailable(transaction) {
		const confirmedNonce = await this.rpc.request('eth_getTransactionCount', [this.from, 'latest']);
		if (hexToBigInt(confirmedNonce) > hexToBigInt(transaction.nonce))
			throw new Error('This nonce has already been mined. Refresh the transaction before taking action.');
	}

	async _assertSignerAvailable() {
		const accounts = await this.rpc.request('eth_accounts');
		const normalized = (accounts || []).map(normalizeAddress);
		if (!normalized.includes(this.from))
			throw new Error(`The Ethereum RPC does not expose the configured signer ${this.from}.`);
	}

	async _getTransaction(hash) {
		if (!HASH_PATTERN.test(hash || ''))
			throw new Error(`Invalid transaction hash: ${hash}`);
		const transaction = await this.rpc.request('eth_getTransactionByHash', [hash]);
		if (!transaction)
			throw new Error(`Transaction not found: ${hash}`);
		return transaction;
	}

	_assertEnabledAndAuthorized(context) {
		if (!this.enabled)
			throw new Error('Transaction control is disabled. Configure the signer-capable RPC and enable it explicitly.');
		if (!this._isAuthorized(context))
			throw new Error('You are not authorized to control transactions from this operator surface.');
	}

	_isAuthorized(context) {
		const id = actorId(context);
		return Boolean(id && this.allowedActors.has(id));
	}

	_purgeExpired() {
		const now = this.now();
		for (const [id, plan] of this.plans) {
			if (plan.expiresAt <= now)
				this.plans.delete(id);
		}
	}
}

function actorId(context) {
	return context && (context.actorId || context.userId);
}

function transactionPanel(transaction, options) {
	const pending = transaction.blockNumber === null;
	const state = pending
		? ':large_yellow_circle: pending'
		: transaction.status === '0x0'
			? ':red_circle: reverted'
			: ':large_green_circle: mined';
	const fields = [
		{type: 'mrkdwn', text: `*State*\n${state}`},
		{type: 'mrkdwn', text: `*Nonce*\n${hexToBigInt(transaction.nonce).toString(10)}`},
		{type: 'mrkdwn', text: `*From*\n\`${transaction.from}\``},
		{type: 'mrkdwn', text: `*To*\n\`${transaction.to || 'contract creation'}\``},
		{type: 'mrkdwn', text: `*Value*\n${hexToBigInt(transaction.value || '0x0').toString(10)} wei`},
		{type: 'mrkdwn', text: `*Hash*\n\`${transaction.hash}\``},
		{type: 'mrkdwn', text: `*Block*\n${pending ? 'pending' : `#${hexToBigInt(transaction.blockNumber).toString(10)}`}`},
		{type: 'mrkdwn', text: `*Confirmations*\n${transaction.confirmations}`},
	];
	const blocks = [
		{type: 'header', text: {type: 'plain_text', text: 'Ethereum transaction control'}},
		{type: 'section', fields},
	];
	if (options.controllable) {
		blocks.push({
			type: 'actions',
			block_id: 'tx_control_actions',
			elements: [
				button('Speed up', 'tx_control_speedup', transaction.hash, 'primary'),
				button('Reroute', 'tx_control_reroute', transaction.hash),
				button('Cancel transaction', 'tx_control_cancel', transaction.hash, 'danger'),
			],
		});
		blocks.push({type: 'context', elements: [{type: 'mrkdwn', text: 'Every action creates a simulated, expiring plan. A second confirmation is required before broadcast.'}]});
	} else if (!pending) {
		blocks.push({type: 'context', elements: [{type: 'mrkdwn', text: 'Mined transactions cannot be modified, cancelled, or rerouted.'}]});
	} else if (!options.enabled) {
		blocks.push({type: 'context', elements: [{type: 'mrkdwn', text: 'Transaction controls are disabled; inspection remains read-only.'}]});
	} else if (!options.owned) {
		blocks.push({type: 'context', elements: [{type: 'mrkdwn', text: 'The configured signer does not own this pending transaction.'}]});
	} else {
		blocks.push({type: 'context', elements: [{type: 'mrkdwn', text: 'You are not authorized to control this transaction.'}]});
	}
	return {text: `Ethereum transaction ${transaction.hash}: ${pending ? 'pending' : 'mined'}.`, blocks};
}

function confirmationPanel(plan) {
	const tx = plan.transaction;
	const fee = tx.gasPrice
		? `Gas price: ${hexToBigInt(tx.gasPrice).toString(10)} wei`
		: `Max fee: ${hexToBigInt(tx.maxFeePerGas).toString(10)} wei; priority: ${hexToBigInt(tx.maxPriorityFeePerGas).toString(10)} wei`;
	const confirmButton = button('Confirm & broadcast', 'tx_control_confirm', plan.id, 'danger');
	confirmButton.confirm = {
		title: {type: 'plain_text', text: 'Broadcast replacement?'},
		text: {type: 'plain_text', text: 'This submits a real Ethereum transaction. This action cannot be recalled after broadcast.'},
		confirm: {type: 'plain_text', text: 'Broadcast'},
		deny: {type: 'plain_text', text: 'Go back'},
		style: 'danger',
	};
	return {
		text: `${actionLabel(plan.action)} plan ready for transaction ${plan.originalHash}. Confirmation required.`,
		blocks: [
			{type: 'header', text: {type: 'plain_text', text: `${actionLabel(plan.action)} review`}},
			{type: 'section', text: {type: 'mrkdwn', text: [
				`*Original:* \`${plan.originalHash}\``,
				`*Nonce:* ${hexToBigInt(tx.nonce).toString(10)}`,
				`*From:* \`${tx.from}\``,
				`*To:* \`${tx.to}\``,
				`*Value:* ${hexToBigInt(tx.value || '0x0').toString(10)} wei`,
				`*Gas limit:* ${hexToBigInt(tx.gas).toString(10)}`,
				`*${fee}*`,
			].join('\n')}},
			{type: 'section', text: {type: 'mrkdwn', text: ':warning: Confirming broadcasts a real replacement transaction. Whichever transaction with this nonce is mined first wins.'}},
			{type: 'actions', block_id: 'tx_control_confirmation', elements: [
				confirmButton,
				button('Discard', 'tx_control_discard', plan.id),
			]},
			{type: 'context', elements: [{type: 'mrkdwn', text: `Plan expires at ${new Date(plan.expiresAt).toISOString()}. Only its creator can confirm it.`}]},
		],
	};
}

function broadcastPanel(plan, hash) {
	return {
		text: `${actionLabel(plan.action)} replacement broadcast: ${hash}`,
		blocks: [
			{type: 'header', text: {type: 'plain_text', text: 'Replacement broadcast'}},
			{type: 'section', text: {type: 'mrkdwn', text: `:large_green_circle: *${actionLabel(plan.action)} submitted*\n• Original: \`${plan.originalHash}\`\n• Replacement: \`${hash}\`\n• Nonce: ${hexToBigInt(plan.originalNonce).toString(10)}`}},
			{type: 'context', elements: [{type: 'mrkdwn', text: 'Broadcast is not confirmation. Inspect both hashes until one is mined.'}]},
		],
	};
}

function copyTransaction(transaction) {
	const copy = {};
	for (const field of ['from', 'to', 'value', 'input', 'nonce', 'accessList']) {
		if (transaction[field] !== undefined && transaction[field] !== null)
			copy[field] = transaction[field];
	}
	return copy;
}

function simulationTransaction(transaction) {
	const copy = Object.assign({}, transaction);
	delete copy.nonce;
	delete copy.gasPrice;
	delete copy.maxFeePerGas;
	delete copy.maxPriorityFeePerGas;
	return copy;
}

function decimalToHex(value) {
	if (typeof value !== 'string' || !/^\d+$/.test(value))
		throw new Error('Value must be a non-negative integer in wei.');
	return bigIntToHex(BigInt(value));
}

function bump(value) {
	return (value * 1125n + 999n) / 1000n;
}

function maxBigInt(...values) {
	return values.reduce((maximum, value) => value > maximum ? value : maximum, 0n);
}

function hexToBigInt(value) {
	if (typeof value !== 'string' || !/^0x[a-f0-9]+$/i.test(value))
		throw new Error(`Invalid hexadecimal quantity: ${value}`);
	return BigInt(value);
}

function bigIntToHex(value) {
	return `0x${value.toString(16)}`;
}

function button(text, actionId, value, style) {
	const result = {type: 'button', text: {type: 'plain_text', text}, action_id: actionId, value};
	if (style)
		result.style = style;
	return result;
}

function actionLabel(action) {
	return {speedup: 'Speed-up', cancel: 'Cancellation', reroute: 'Reroute'}[action] || action;
}

module.exports = {
	TransactionControl,
	DEFAULT_PLAN_TTL_MS,
	bigIntToHex,
	bump,
	confirmationPanel,
	decimalToHex,
	hexToBigInt,
	transactionPanel,
};

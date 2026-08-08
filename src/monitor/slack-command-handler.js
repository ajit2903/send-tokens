'use strict'

class SlackCommandHandler {
	constructor(options) {
		this.monitor = options.monitor;
		this.addressStore = options.addressStore;
		this.transactionControl = options.transactionControl || null;
	}

	async handle(rawText, context={}) {
		const text = stripMentions(rawText).trim();
		const [command='help', ...args] = text.split(/\s+/);
		switch (command.toLowerCase()) {
		case 'help':
		case 'commands':
			return helpText();
		case 'status':
			return formatStatus(this.monitor.status());
		case 'watch':
			return this._watch(args[0]);
		case 'unwatch':
			return this._unwatch(args[0]);
		case 'list':
		case 'watches':
			return formatWatches(this.addressStore.list());
		case 'blocks':
			return this._blocks(args[0]);
		case 'block':
			return formatBlock(await this.monitor.getBlock(args[0] || 'latest'));
		case 'tx':
		case 'transaction':
			if (!args[0])
				throw new Error('Usage: `tx <transaction-hash>`');
			if (this.transactionControl)
				return this.transactionControl.inspect(args[0], context);
			return formatTransaction(await this.monitor.getTransaction(args[0]));
		default:
			return `Unknown command: \`${command}\`\n\n${helpText()}`;
		}
	}

	_watch(address) {
		if (!address)
			throw new Error('Usage: `watch <wallet-address>`');
		const changed = this.addressStore.add(address);
		return changed ? `Watching \`${address.toLowerCase()}\`.` : `Already watching \`${address.toLowerCase()}\`.`;
	}

	_unwatch(address) {
		if (!address)
			throw new Error('Usage: `unwatch <wallet-address>`');
		const changed = this.addressStore.remove(address);
		return changed ? `Stopped watching \`${address.toLowerCase()}\`.` : `Address was not being watched: \`${address.toLowerCase()}\`.`;
	}

	_blocks(value) {
		if (!value)
			return `All-block feed is *${this.monitor.status().postEveryBlock ? 'on' : 'off'}*.`;
		if (!['on', 'off'].includes(value.toLowerCase()))
			throw new Error('Usage: `blocks on|off`');
		const enabled = this.monitor.setPostEveryBlock(value.toLowerCase() === 'on');
		return `All-block feed is now *${enabled ? 'on' : 'off'}* for this monitor process.`;
	}
}

function stripMentions(text) {
	return (text || '').replace(/<@[A-Z0-9]+>/gi, ' ');
}

function helpText() {
	return [
		'*Ethereum monitor commands*',
		'• `status` — connection, chain, latest block, and watch count',
		'• `watch <address>` — alert on native and ERC-20 activity',
		'• `unwatch <address>` — remove a watched address',
		'• `list` — show watched addresses',
		'• `blocks on|off` — enable or disable one Slack message per block',
		'• `block [latest|number|hash]` — inspect a block',
		'• `tx <hash>` — open the transaction inspection/control panel',
		'• `help` — show these commands',
	].join('\n');
}

function formatStatus(status) {
	const connection = status.connected ? ':large_green_circle: connected' : ':red_circle: disconnected';
	return [
		'*Ethereum monitor status*',
		`• Socket: ${connection}`,
		`• Chain ID: ${status.chainId === null ? 'unknown' : status.chainId}`,
		`• Latest block: ${status.latestBlock === null ? 'waiting' : `#${status.latestBlock}`}`,
		`• All-block feed: ${status.postEveryBlock ? 'on' : 'off'}`,
		`• Watched addresses: ${status.watchAddresses.length}`,
	].join('\n');
}

function formatWatches(addresses) {
	if (!addresses.length)
		return 'No wallet addresses are being watched. Use `watch <address>`.';
	return `*Watched addresses*\n${addresses.map(address => `• \`${address}\``).join('\n')}`;
}

function formatBlock(block) {
	return [
		`*Ethereum block #${block.number}*`,
		`• Hash: \`${block.hash}\``,
		`• Parent: \`${block.parentHash}\``,
		`• Time: ${block.timestamp}`,
		`• Transactions: ${block.transactions}`,
		`• Gas: ${block.gasUsed}/${block.gasLimit}`,
	].join('\n');
}

function formatTransaction(transaction) {
	const state = transaction.blockNumber === null
		? ':large_yellow_circle: pending'
		: transaction.status === '0x0'
			? ':red_circle: reverted'
			: ':large_green_circle: mined';
	return [
		'*Ethereum transaction*',
		`• State: ${state}`,
		`• Hash: \`${transaction.hash}\``,
		`• From: \`${transaction.from}\``,
		`• To: \`${transaction.to || 'contract creation'}\``,
		`• Value: ${transaction.value} wei`,
		`• Block: ${transaction.blockNumber === null ? 'pending' : `#${transaction.blockNumber}`}`,
		`• Confirmations: ${transaction.confirmations}`,
	].join('\n');
}

module.exports = {
	SlackCommandHandler,
	formatBlock,
	formatStatus,
	formatTransaction,
	formatWatches,
	helpText,
	stripMentions,
};

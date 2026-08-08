'use strict'

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const {AddressStore, addressTopic} = require('../src/monitor/address-store');
const {BlockMonitor} = require('../src/monitor/block-monitor');
const {loadConfig, loadDotEnv} = require('../src/monitor/config');
const {JsonRpcSocket} = require('../src/monitor/json-rpc-socket');
const {SlackCommandHandler, stripMentions} = require('../src/monitor/slack-command-handler');
const {SlackSocketClient} = require('../src/monitor/slack-socket-client');
const {TransactionControl} = require('../src/monitor/transaction-control');
const {handleTransactionInteraction, isCommandEvent} = require('../src/slack-monitor');

const ADDRESS_A = '0x1111111111111111111111111111111111111111';
const ADDRESS_B = '0x2222222222222222222222222222222222222222';
const TOKEN = '0x3333333333333333333333333333333333333333';
const HASH = `0x${'a'.repeat(64)}`;

describe('Slack block monitor', function() {
	it('loads monitor configuration from a dotenv file without overriding the process environment', function() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'send-tokens-config-'));
		const file = path.join(directory, '.env');
		fs.writeFileSync(file, [
			'SLACK_APP_TOKEN=xapp-from-file',
			'SLACK_BOT_TOKEN="xoxb-from-file"',
			'ETHEREUM_WS_URL=wss://example.test/key',
			'POST_EVERY_BLOCK=true # optional comment',
		].join('\n'));
		const env = loadDotEnv(file, {SLACK_BOT_TOKEN: 'xoxb-from-process'});
		const config = loadConfig(env);
		assert.equal(config.slackAppToken, 'xapp-from-file');
		assert.equal(config.slackBotToken, 'xoxb-from-process');
		assert.equal(config.ethereumWsUrl, 'wss://example.test/key');
		assert.equal(config.postEveryBlock, true);
		fs.unlinkSync(file);
		fs.rmdirSync(directory);
	});

	it('requires an owner and Slack allowlist when transaction control is enabled', function() {
		assert.throws(() => loadConfig({
			SLACK_APP_TOKEN: 'xapp-test',
			SLACK_BOT_TOKEN: 'xoxb-test',
			ETHEREUM_WS_URL: 'wss://example.test',
			TRANSACTION_CONTROL_ENABLED: 'true',
		}), /TRANSACTION_CONTROL_FROM/);
		const config = loadConfig({
			SLACK_APP_TOKEN: 'xapp-test',
			SLACK_BOT_TOKEN: 'xoxb-test',
			ETHEREUM_WS_URL: 'wss://example.test',
			TRANSACTION_CONTROL_ENABLED: 'true',
			TRANSACTION_CONTROL_FROM: ADDRESS_A,
			TRANSACTION_CONTROL_SLACK_USERS: 'U123,U456',
		});
		assert.equal(config.transactionControlEnabled, true);
		assert.deepEqual(config.transactionControlSlackUsers, ['U123', 'U456']);
	});

	it('normalizes and persists watched addresses', function() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'send-tokens-monitor-'));
		const file = path.join(directory, 'state.json');
		const store = new AddressStore({file});
		assert.equal(store.add(ADDRESS_A.toUpperCase().replace('0X', '0x')), true);
		assert.equal(store.add(ADDRESS_A), false);
		assert.deepEqual(store.list(), [ADDRESS_A]);

		const restored = new AddressStore({file});
		assert.deepEqual(restored.list(), [ADDRESS_A]);
		assert.equal(restored.remove(ADDRESS_A), true);
		assert.deepEqual(restored.list(), []);
		fs.unlinkSync(file);
		fs.rmdirSync(directory);
	});

	it('finds native and ERC-20 activity without duplicate logs', async function() {
		const transferLog = {
			address: TOKEN,
			transactionHash: HASH,
			logIndex: '0x0',
			topics: [
				'0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
				addressTopic(ADDRESS_B),
				addressTopic(ADDRESS_A),
			],
			data: '0x64',
		};
		const rpc = new FakeRpc(async method => {
			if (method === 'eth_getLogs')
				return [transferLog];
			throw new Error(`Unexpected RPC method: ${method}`);
		});
		const alerts = [];
		const monitor = new BlockMonitor({
			rpc,
			addressStore: new AddressStore({initial: [ADDRESS_A]}),
			onAlert: message => alerts.push(message),
		});
		const block = {
			number: '0x10',
			hash: `0x${'b'.repeat(64)}`,
			parentHash: `0x${'c'.repeat(64)}`,
			timestamp: '0x1',
			gasUsed: '0x5208',
			gasLimit: '0x100000',
			transactions: [{
				hash: HASH,
				from: ADDRESS_B,
				to: ADDRESS_A,
				value: '0x2a',
			}],
		};

		await monitor._acceptBlock(block);
		assert.equal(alerts.length, 1);
		assertMatches(alerts[0], /Native incoming/);
		assertMatches(alerts[0], /ERC-20 incoming/);
		assert.equal((alerts[0].match(/ERC-20 incoming/g) || []).length, 1);
	});

	it('polls latest blocks and catches up in bounded batches', async function() {
		const blocks = [1, 2, 3, 4, 5].map(number => ({
			number: `0x${number.toString(16)}`,
			hash: `0x${number.toString(16).padStart(64, '0')}`,
			parentHash: `0x${Math.max(number - 1, 0).toString(16).padStart(64, '0')}`,
			transactions: [],
		}));
		const rpc = new FakeRpc(async (method, params) => {
			if (method !== 'eth_getBlockByNumber')
				throw new Error(`Unexpected RPC method: ${method}`);
			if (params[0] === 'latest')
				return blocks[4];
			return blocks[Number.parseInt(params[0], 16) - 1];
		});
		const monitor = new BlockMonitor({
			rpc,
			addressStore: new AddressStore(),
			maxCatchupBlocks: 2,
			catchupMode: 'batch',
			initialLatest: {number: 1, hash: blocks[0].hash},
		});
		const accepted = [];
		monitor.on('block', block => accepted.push(block.number));
		monitor.started = true;

		assert.equal(await monitor.pollLatest(), true);
		assert.deepEqual(accepted, [2, 3]);
		assert.equal(await monitor.pollLatest(), true);
		assert.deepEqual(accepted, [2, 3, 4, 5]);
	});

	it('does not overlap timed latest-block polls', async function() {
		let release;
		const wait = new Promise(resolve => { release = resolve; });
		const rpc = new FakeRpc(async () => {
			await wait;
			return null;
		});
		const monitor = new BlockMonitor({rpc, addressStore: new AddressStore()});
		monitor.started = true;

		const first = monitor.pollLatest();
		assert.equal(await monitor.pollLatest(), false);
		release();
		assert.equal(await first, false);
	});

	it('handles Slack commands and mention text', async function() {
		const store = new AddressStore();
		const monitor = {
			postEveryBlock: false,
			status: () => ({
				connected: true,
				chainId: 1,
				latestBlock: 123,
				postEveryBlock: monitor.postEveryBlock,
				watchAddresses: store.list(),
			}),
			setPostEveryBlock: enabled => {
				monitor.postEveryBlock = enabled;
				return enabled;
			},
		};
		const commands = new SlackCommandHandler({monitor, addressStore: store});
		assert.equal(stripMentions(`<@U123> watch ${ADDRESS_A}`).trim(), `watch ${ADDRESS_A}`);
		assertMatches(await commands.handle(`watch ${ADDRESS_A}`), /Watching/);
		assertMatches(await commands.handle('status'), /Chain ID: 1/);
		assertMatches(await commands.handle('blocks on'), /now \*on\*/);
		assert.equal(monitor.postEveryBlock, true);
		assertMatches(await commands.handle('blocks'), /is \*on\*/);
		assertMatches(await commands.handle('list'), new RegExp(ADDRESS_A));
		assertMatches(await commands.handle(`unwatch ${ADDRESS_A}`), /Stopped watching/);
	});

	it('acknowledges Slack envelopes before emitting events', function(done) {
		class FakeWebSocket {}
		FakeWebSocket.OPEN = 1;
		const sent = [];
		const client = new SlackSocketClient({
			appToken: 'xapp-test',
			botToken: 'xoxb-test',
			WebSocket: FakeWebSocket,
		});
		client.socket = {
			readyState: FakeWebSocket.OPEN,
			send: payload => sent.push(JSON.parse(payload)),
		};
		client.once('event', event => {
			assert.deepEqual(sent, [{envelope_id: 'envelope-1'}]);
			assert.equal(event.type, 'app_mention');
			done();
		});
		client._handleMessage(JSON.stringify({
			type: 'events_api',
			envelope_id: 'envelope-1',
			payload: {event: {type: 'app_mention'}},
		}));
	});

	it('acknowledges and emits Slack slash commands', function(done) {
		class FakeWebSocket {}
		FakeWebSocket.OPEN = 1;
		const sent = [];
		const client = new SlackSocketClient({
			appToken: 'xapp-test',
			botToken: 'xoxb-test',
			WebSocket: FakeWebSocket,
		});
		client.socket = {
			readyState: FakeWebSocket.OPEN,
			send: payload => sent.push(JSON.parse(payload)),
		};
		client.once('slash_command', payload => {
			assert.deepEqual(sent, [{envelope_id: 'envelope-command'}]);
			assert.equal(payload.command, '/eth-monitor');
			done();
		});
		client._handleMessage(JSON.stringify({
			type: 'slash_commands',
			envelope_id: 'envelope-command',
			payload: {command: '/eth-monitor', text: 'status'},
		}));
	});

	it('acknowledges and emits Slack interactive payloads', function(done) {
		class FakeWebSocket {}
		FakeWebSocket.OPEN = 1;
		const sent = [];
		const client = new SlackSocketClient({
			appToken: 'xapp-test',
			botToken: 'xoxb-test',
			WebSocket: FakeWebSocket,
		});
		client.socket = {
			readyState: FakeWebSocket.OPEN,
			send: payload => sent.push(JSON.parse(payload)),
		};
		client.once('interactive', payload => {
			assert.deepEqual(sent, [{envelope_id: 'envelope-interactive'}]);
			assert.equal(payload.type, 'block_actions');
			done();
		});
		client._handleMessage(JSON.stringify({
			type: 'interactive',
			envelope_id: 'envelope-interactive',
			payload: {type: 'block_actions'},
		}));
	});

	it('creates, simulates, and explicitly confirms an owned pending speed-up', async function() {
		const calls = [];
		const pending = pendingTransaction();
		const replacementHash = `0x${'d'.repeat(64)}`;
		const rpc = new FakeRpc(async (method, params) => {
			calls.push({method, params});
			switch (method) {
			case 'eth_accounts': return [ADDRESS_A];
			case 'eth_getTransactionByHash': return pending;
			case 'eth_getTransactionCount': return '0x6';
			case 'eth_gasPrice': return '0x64';
			case 'eth_estimateGas': return '0x5208';
			case 'eth_call': return '0x';
			case 'eth_sendTransaction': return replacementHash;
			default: throw new Error(`Unexpected RPC method: ${method}`);
			}
		});
		const control = new TransactionControl({
			rpc,
			enabled: true,
			from: ADDRESS_A,
			allowedSlackUsers: ['U123'],
			randomBytes: () => Buffer.from('0123456789abcdef01234567', 'hex'),
		});
		const context = {userId: 'U123', channelId: 'C123'};
		const inspected = await control.inspect(HASH, context);
		assert.equal(inspected.blocks.some(block => block.type === 'actions'), true);

		const review = await control.prepare('speedup', HASH, context);
		const confirmation = review.blocks.find(block => block.block_id === 'tx_control_confirmation');
		assert.equal(confirmation.elements[0].confirm.style, 'danger');
		const planId = confirmation.elements[0].value;
		const broadcast = await control.confirm(planId, context);
		assertMatches(broadcast.text, new RegExp(replacementHash));

		const sent = calls.find(call => call.method === 'eth_sendTransaction').params[0];
		assert.equal(sent.nonce, '0x7');
		assert.equal(sent.to, ADDRESS_B);
		assert.equal(sent.gas, '0x5208');
		assert.equal(sent.gasPrice, '0x71');
		assert.equal(calls.filter(call => call.method === 'eth_call').length, 2);
	});

	it('raises both EIP-1559 fee caps for a replacement', async function() {
		const transaction = Object.assign(pendingTransaction(), {
			type: '0x2',
			gasPrice: undefined,
			maxFeePerGas: '0x64',
			maxPriorityFeePerGas: '0x0a',
		});
		let estimated;
		const rpc = new FakeRpc(async (method, params) => {
			switch (method) {
			case 'eth_accounts': return [ADDRESS_A];
			case 'eth_getTransactionByHash': return transaction;
			case 'eth_getTransactionCount': return '0x6';
			case 'eth_getBlockByNumber': return {baseFeePerGas: '0x32'};
			case 'eth_maxPriorityFeePerGas': return '0x14';
			case 'eth_estimateGas':
				estimated = params[0];
				return '0x5208';
			case 'eth_call': return '0x';
			default: throw new Error(`Unexpected RPC method: ${method}`);
			}
		});
		const control = new TransactionControl({
			rpc,
			enabled: true,
			from: ADDRESS_A,
			allowedSlackUsers: ['U123'],
		});
		const review = await control.prepare('cancel', HASH, {userId: 'U123', channelId: 'C123'});
		assertMatches(review.text, /Cancellation plan ready/);
		const plan = Array.from(control.plans.values())[0];
		assert.equal(plan.transaction.maxPriorityFeePerGas, '0x430e2340');
		assert.equal(plan.transaction.maxFeePerGas, '0x430e23a4');
		assert.equal(estimated.maxFeePerGas, undefined);
		assert.equal(estimated.maxPriorityFeePerGas, undefined);
	});

	it('shows mined confirmation state without transaction controls', async function() {
		const mined = Object.assign(pendingTransaction(), {blockNumber: '0x10'});
		const rpc = new FakeRpc(async method => {
			switch (method) {
			case 'eth_getTransactionByHash': return mined;
			case 'eth_getTransactionReceipt': return {status: '0x0'};
			case 'eth_blockNumber': return '0x12';
			default: throw new Error(`Unexpected RPC method: ${method}`);
			}
		});
		const control = new TransactionControl({rpc, enabled: false});
		const panel = await control.inspect(HASH, {});
		assertMatches(JSON.stringify(panel.blocks), /reverted/);
		assertMatches(JSON.stringify(panel.blocks), /Confirmations/);
		assert.equal(panel.blocks.some(block => block.type === 'actions'), false);
	});

	it('refuses transaction control for mined, foreign, and unauthorized transactions', async function() {
		let transaction = Object.assign(pendingTransaction(), {blockNumber: '0x10'});
		const rpc = new FakeRpc(async method => {
			if (method === 'eth_accounts')
				return [ADDRESS_A];
			if (method === 'eth_getTransactionByHash')
				return transaction;
			throw new Error(`Unexpected RPC method: ${method}`);
		});
		const control = new TransactionControl({
			rpc,
			enabled: true,
			from: ADDRESS_A,
			allowedSlackUsers: ['U123'],
		});
		await assert.rejects(control.prepare('cancel', HASH, {userId: 'U123'}), /Only pending transactions/);
		transaction = Object.assign(pendingTransaction(), {from: ADDRESS_B});
		await assert.rejects(control.prepare('cancel', HASH, {userId: 'U123'}), /does not own/);
		await assert.rejects(control.prepare('cancel', HASH, {userId: 'U999'}), /not authorized/);
	});

	it('opens the reroute modal and posts a simulated review from Slack interactions', async function() {
		const opened = [];
		const posted = [];
		const prepared = [];
		const services = {
			transactionControl: {
				assertAuthorized: () => {},
				rerouteModal: (hash, channelId) => ({hash, channelId}),
				prepare: async (action, hash, context, replacement) => {
					prepared.push({action, hash, context, replacement});
					return {text: 'review'};
				},
			},
			slack: {
				openView: async (triggerId, view) => opened.push({triggerId, view}),
				postMessage: async (channelId, message) => posted.push({channelId, message}),
			},
		};
		await handleTransactionInteraction({
			type: 'block_actions',
			trigger_id: 'trigger-1',
			user: {id: 'U123'},
			channel: {id: 'C123'},
			actions: [{action_id: 'tx_control_reroute', value: HASH}],
		}, services);
		assert.deepEqual(opened, [{triggerId: 'trigger-1', view: {hash: HASH, channelId: 'C123'}}]);

		await handleTransactionInteraction({
			type: 'view_submission',
			user: {id: 'U123'},
			view: {
				callback_id: 'tx_control_reroute_submit',
				private_metadata: JSON.stringify({hash: HASH, channelId: 'C123'}),
				state: {values: {
					destination: {address: {value: ADDRESS_B}},
					value: {wei: {value: '42'}},
				}},
			},
		}, services);
		assert.deepEqual(prepared, [{
			action: 'reroute',
			hash: HASH,
			context: {userId: 'U123', channelId: 'C123'},
			replacement: {to: ADDRESS_B, value: '42'},
		}]);
		assert.equal(posted[0].channelId, 'C123');
	});

	it('matches JSON-RPC responses to requests', async function() {
		class FakeWebSocket {}
		FakeWebSocket.OPEN = 1;
		let request;
		const rpc = new JsonRpcSocket('ws://example.test', {WebSocket: FakeWebSocket});
		rpc.socket = {
			readyState: FakeWebSocket.OPEN,
			send: (payload, callback) => {
				request = JSON.parse(payload);
				callback();
			},
		};
		const response = rpc.request('eth_chainId');
		rpc._handleMessage(JSON.stringify({jsonrpc: '2.0', id: request.id, result: '0x1'}));
		assert.equal(await response, '0x1');
	});

	it('accepts mentions and direct messages but ignores bot events', function() {
		assert.equal(isCommandEvent({type: 'app_mention'}), true);
		assert.equal(isCommandEvent({type: 'message', channel_type: 'im'}), true);
		assert.equal(isCommandEvent({type: 'message', channel_type: 'channel'}), false);
		assert.equal(isCommandEvent({type: 'app_mention', bot_id: 'B123'}), false);
	});
});

class FakeRpc extends EventEmitter {
	constructor(handler) {
		super();
		this.handler = handler;
	}

	request(method, params) {
		return this.handler(method, params);
	}

	isConnected() {
		return true;
	}
}

function assertMatches(value, pattern) {
	assert.ok(pattern.test(value), `${JSON.stringify(value)} did not match ${pattern}`);
}

function pendingTransaction() {
	return {
		hash: HASH,
		from: ADDRESS_A,
		to: ADDRESS_B,
		value: '0x2a',
		input: '0x',
		nonce: '0x7',
		gas: '0x5208',
		gasPrice: '0x64',
		blockNumber: null,
		type: '0x0',
	};
}

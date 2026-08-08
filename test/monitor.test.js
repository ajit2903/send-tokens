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
const {isCommandEvent} = require('../src/slack-monitor');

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

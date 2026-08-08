'use strict'

const assert = require('assert');
const http = require('http');
const {loadTransactionPanelConfig} = require('../src/monitor/config');
const {TransactionPanelServer} = require('../src/monitor/transaction-panel-server');

const TOKEN = 'test-operator-token-that-is-longer-than-32-characters';
const HASH = `0x${'a'.repeat(64)}`;
const REPLACEMENT_HASH = `0x${'b'.repeat(64)}`;
const ADDRESS_A = '0x1111111111111111111111111111111111111111';
const ADDRESS_B = '0x2222222222222222222222222222222222222222';

describe('Transaction panel', function() {
	it('validates safe loopback-only configuration', function() {
		const config = loadTransactionPanelConfig({
			ETHEREUM_WS_URL: 'wss://example.test',
			TRANSACTION_CONTROL_ENABLED: 'true',
			TRANSACTION_CONTROL_FROM: ADDRESS_A,
			TRANSACTION_PANEL_TOKEN: TOKEN,
		});
		assert.equal(config.transactionPanelHost, '127.0.0.1');
		assert.equal(config.transactionPanelPort, 8787);
		assert.throws(() => loadTransactionPanelConfig({
			ETHEREUM_WS_URL: 'wss://example.test',
			TRANSACTION_CONTROL_ENABLED: 'true',
			TRANSACTION_CONTROL_FROM: ADDRESS_A,
			TRANSACTION_PANEL_TOKEN: TOKEN,
			TRANSACTION_PANEL_HOST: '0.0.0.0',
		}), /loopback-only/);
	});

	it('serves the console while protecting every transaction API', async function() {
		const calls = [];
		const transaction = {
			hash: HASH,
			from: ADDRESS_A,
			to: ADDRESS_B,
			value: '0x2a',
			nonce: '0x7',
			gas: '0x5208',
			gasPrice: '0x64',
			input: '0x',
			blockNumber: null,
			confirmations: '0',
		};
		const plan = {
			id: '0123456789abcdef01234567',
			action: 'reroute',
			originalHash: HASH,
			expiresAt: Date.now() + 300000,
			transaction,
		};
		const control = {
			status: () => ({enabled: true, from: ADDRESS_A, allowedActors: 1}),
			getDetails: async (hash, context) => {
				calls.push({method: 'details', hash, context});
				return {transaction, controls: {controllable: true, enabled: true, owned: true}};
			},
			createPlan: async (action, hash, context, replacement) => {
				calls.push({method: 'plan', action, hash, context, replacement});
				return plan;
			},
			broadcast: async (id, context) => {
				calls.push({method: 'broadcast', id, context});
				return {plan, hash: REPLACEMENT_HASH};
			},
			discard: () => {},
		};
		const rpc = {isConnected: () => true, request: async () => '0x1'};
		const server = new TransactionPanelServer({
			transactionControl: control,
			rpc,
			token: TOKEN,
			host: '127.0.0.1',
			port: 0,
		});
		const address = await server.start();
		try {
			const page = await request(address, '/');
			assert.equal(page.status, 200);
			assert.ok(page.body.includes('Transaction Console'));
			assertMatches(page.headers['content-security-policy'], /frame-ancestors 'none'/);

			const unauthorized = await request(address, `/api/transactions/${HASH}`);
			assert.equal(unauthorized.status, 401);

			const details = await request(address, `/api/transactions/${HASH}`, {token: TOKEN});
			assert.equal(details.status, 200);
			assert.equal(JSON.parse(details.body).transaction.valueWei, '42');

			const created = await request(address, '/api/plans', {
				token: TOKEN,
				method: 'POST',
				body: {action: 'reroute', hash: HASH, to: ADDRESS_B, valueWei: '42'},
			});
			assert.equal(created.status, 201);
			assert.equal(JSON.parse(created.body).plan.id, plan.id);

			const broadcast = await request(address, `/api/plans/${plan.id}/broadcast`, {token: TOKEN, method: 'POST'});
			assert.equal(JSON.parse(broadcast.body).hash, REPLACEMENT_HASH);
			assert.equal(calls.every(call => !call.context || call.context.actorId === 'web-panel'), true);
		} finally {
			await server.stop();
		}
	});
});

function request(base, pathname, options={}) {
	const target = new URL(pathname, base);
	const body = options.body ? JSON.stringify(options.body) : null;
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: target.hostname,
			port: target.port,
			path: target.pathname,
			method: options.method || 'GET',
			headers: Object.assign({}, options.token ? {Authorization: `Bearer ${options.token}`} : {}, body ? {
				'Content-Type': 'application/json',
				'Content-Length': Buffer.byteLength(body),
			} : {}),
		}, response => {
			let data = '';
			response.setEncoding('utf8');
			response.on('data', chunk => { data += chunk; });
			response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body: data}));
		});
		req.on('error', reject);
		if (body)
			req.write(body);
		req.end();
	});
}

function assertMatches(value, pattern) {
	assert.ok(pattern.test(value), `${JSON.stringify(value)} did not match ${pattern}`);
}

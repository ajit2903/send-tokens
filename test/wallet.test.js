'use strict'

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const {loadWalletServiceConfig} = require('../src/monitor/config');
const {WalletApiServer} = require('../src/wallet/wallet-api-server');
const {WalletController, encodeErc20Transfer} = require('../src/wallet/wallet-controller');
const {WalletLedger} = require('../src/wallet/wallet-ledger');

const ADDRESS_A = '0x1111111111111111111111111111111111111111';
const ADDRESS_B = '0x2222222222222222222222222222222222222222';
const ADDRESS_C = '0x3333333333333333333333333333333333333333';
const TOKEN = '0x4444444444444444444444444444444444444444';
const HASH = `0x${'a'.repeat(64)}`;
const WITHDRAWAL_HASH = `0x${'b'.repeat(64)}`;
const BLOCK_HASH = `0x${'c'.repeat(64)}`;
const OPERATOR_TOKEN = 'wallet-operator-token-that-is-longer-than-32-characters';

describe('Main wallet service', function() {
	it('loads testnet-first configuration and requires explicit mainnet approval', function() {
		const config = loadWalletServiceConfig(baseEnvironment());
		assert.deepEqual(config.walletAllowedChainIds, [11155111]);
		assert.equal(config.walletFrom, ADDRESS_A);
		assert.equal(config.walletAssetLimits.native, '1000');
		assert.equal(config.walletPollIntervalSeconds, 15);
		assert.equal(config.walletMaxCatchupBlocks, 500);
		assert.throws(() => loadWalletServiceConfig(Object.assign(baseEnvironment(), {
			WALLET_ALLOWED_CHAIN_IDS: '1',
		})), /WALLET_ALLOW_MAINNET/);
		assert.throws(() => loadWalletServiceConfig(Object.assign(baseEnvironment(), {
			WALLET_WITHDRAWAL_ALLOWLIST: '',
		})), /WITHDRAWAL_ALLOWLIST/);
	});

	it('persists deposits and prevents idempotency-key reuse with different withdrawal data', function() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'send-tokens-wallet-'));
		const file = path.join(directory, 'wallet.json');
		let nextId = 0;
		const ledger = new WalletLedger({file, createId: () => String(++nextId).padStart(24, '0')});
		ledger.recordDeposit({
			asset: 'native', txHash: HASH, from: ADDRESS_B, to: ADDRESS_A,
			amountRaw: '42', blockNumber: 100, blockHash: BLOCK_HASH,
		});
		ledger.recordDeposit({
			asset: 'native', txHash: HASH, from: ADDRESS_B, to: ADDRESS_A,
			amountRaw: '42', blockNumber: 100, blockHash: BLOCK_HASH,
		});
		assert.equal(ledger.listDeposits().length, 1);

		const input = {
			idempotencyKey: 'order-1234', asset: 'native', from: ADDRESS_A,
			to: ADDRESS_B, amountRaw: '10', chainId: 11155111,
			transaction: {from: ADDRESS_A, to: ADDRESS_B, value: '0xa'},
		};
		const first = ledger.createWithdrawal(input);
		assert.equal(ledger.createWithdrawal(input).id, first.id);
		assert.throws(() => ledger.createWithdrawal(Object.assign({}, input, {amountRaw: '11'})), /different withdrawal/);
		assert.equal(new WalletLedger({file}).listWithdrawals().length, 1);
		ledger.updateSyncState({number: 100, hash: BLOCK_HASH});
		assert.deepEqual(new WalletLedger({file}).getSyncState(), {
			lastScannedBlock: 100,
			lastScannedHash: BLOCK_HASH,
		});
		fs.unlinkSync(file);
		fs.rmdirSync(directory);
	});

	it('confirms deposits and broadcasts a limited allowlisted withdrawal once', async function() {
		const calls = [];
		const rpc = fakeRpc(async (method, params) => {
			calls.push({method, params});
			if (method === 'eth_chainId') return '0xaa36a7';
			if (method === 'eth_accounts') return [ADDRESS_A];
			if (method === 'eth_getBalance') return '0x100000';
			if (method === 'eth_gasPrice') return '0x1';
			if (method === 'eth_estimateGas') return '0x5208';
			if (method === 'eth_getTransactionReceipt') return {blockHash: BLOCK_HASH, status: '0x1'};
			if (method === 'eth_sendTransaction') return WITHDRAWAL_HASH;
			throw new Error(`Unexpected method: ${method}`);
		});
		let nextId = 0;
		const ledger = new WalletLedger({createId: () => String(++nextId).padStart(24, '0')});
		const controller = new WalletController({
			rpc,
			ledger,
			from: ADDRESS_A,
			confirmations: 2,
			allowedChainIds: [11155111],
			withdrawalAllowlist: [ADDRESS_B],
			assetLimits: {native: '1000'},
		});

		await controller.processBlock({
			number: 100,
			hash: BLOCK_HASH,
			activities: [{
				type: 'native', direction: 'in', hash: HASH,
				from: ADDRESS_C, to: ADDRESS_A, amount: '42',
			}],
		});
		assert.equal(ledger.listDeposits()[0].status, 'pending');
		await controller.processBlock({number: 101, hash: `0x${'d'.repeat(64)}`, activities: []});
		assert.equal(ledger.listDeposits()[0].status, 'confirmed');
		assert.equal(ledger.getSyncState().lastScannedBlock, 101);

		const planned = await controller.createWithdrawal({
			idempotencyKey: 'customer-order-1', to: ADDRESS_B, amountRaw: '42',
		});
		assert.equal(planned.status, 'planned');
		assert.equal(planned.transaction.value, '0x2a');
		await assert.rejects(controller.createWithdrawal({
			idempotencyKey: 'customer-order-2', to: ADDRESS_C, amountRaw: '42',
		}), /not allowlisted/);
		await assert.rejects(controller.broadcastWithdrawal(planned.id, 'yes'), /BROADCAST/);
		const broadcast = await controller.broadcastWithdrawal(planned.id, 'BROADCAST');
		assert.equal(broadcast.status, 'broadcast');
		assert.equal(broadcast.txHash, WITHDRAWAL_HASH);
		await assert.rejects(controller.broadcastWithdrawal(planned.id, 'BROADCAST'), /status broadcast/);
		assert.equal(calls.filter(call => call.method === 'eth_sendTransaction').length, 1);
	});

	it('encodes ERC-20 transfer data without accepting floating-point amounts', function() {
		assert.equal(
			encodeErc20Transfer(ADDRESS_B, 42n),
			`0xa9059cbb${ADDRESS_B.slice(2).padStart(64, '0')}${'2a'.padStart(64, '0')}`,
		);
	});

	it('protects wallet endpoints and requires an idempotency key', async function() {
		const calls = [];
		const withdrawal = {id: '0123456789abcdef01234567', status: 'planned'};
		const controller = {
			status: async () => ({connected: true, chainId: 11155111}),
			createWithdrawal: async input => {
				calls.push(input);
				if (!input.idempotencyKey)
					throw new Error('Idempotency-Key is required.');
				return withdrawal;
			},
			broadcastWithdrawal: async (id, confirmation) => Object.assign({}, withdrawal, {id, confirmation}),
		};
		const ledger = {listDeposits: () => [], listWithdrawals: () => [withdrawal]};
		const server = new WalletApiServer({
			controller, ledger, token: OPERATOR_TOKEN, host: '127.0.0.1', port: 0,
		});
		const address = await server.start();
		try {
			assert.equal((await request(address, '/api/status')).status, 401);
			assert.equal((await request(address, '/api/deposits', {token: OPERATOR_TOKEN})).status, 200);
			const created = await request(address, '/api/withdrawals', {
				token: OPERATOR_TOKEN,
				method: 'POST',
				idempotencyKey: 'customer-order-1',
				body: {to: ADDRESS_B, amountRaw: '42'},
			});
			assert.equal(created.status, 201);
			assert.equal(calls[0].idempotencyKey, 'customer-order-1');
		} finally {
			await server.stop();
		}
	});
});

function baseEnvironment() {
	return {
		ETHEREUM_WS_URL: 'wss://example.test',
		WALLET_FROM: ADDRESS_A,
		WALLET_OPERATOR_TOKEN: OPERATOR_TOKEN,
		WALLET_WITHDRAWAL_ALLOWLIST: ADDRESS_B,
		WALLET_ASSET_LIMITS: `native:1000,${TOKEN}:500`,
	};
}

function fakeRpc(handler) {
	return {isConnected: () => true, request: handler};
}

function request(base, pathname, options={}) {
	const target = new URL(pathname, base);
	const body = options.body ? JSON.stringify(options.body) : null;
	const headers = {};
	if (options.token)
		headers.Authorization = `Bearer ${options.token}`;
	if (options.idempotencyKey)
		headers['Idempotency-Key'] = options.idempotencyKey;
	if (body) {
		headers['Content-Type'] = 'application/json';
		headers['Content-Length'] = Buffer.byteLength(body);
	}
	return new Promise((resolve, reject) => {
		const req = http.request({
			hostname: target.hostname,
			port: target.port,
			path: target.pathname,
			method: options.method || 'GET',
			headers,
		}, response => {
			let data = '';
			response.setEncoding('utf8');
			response.on('data', chunk => { data += chunk; });
			response.on('end', () => resolve({status: response.statusCode, body: data}));
		});
		req.on('error', reject);
		if (body)
			req.write(body);
		req.end();
	});
}

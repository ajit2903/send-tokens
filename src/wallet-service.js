#!/usr/bin/env node
'use strict'

const {AddressStore} = require('./monitor/address-store');
const {BlockMonitor} = require('./monitor/block-monitor');
const {loadDotEnv, loadWalletServiceConfig} = require('./monitor/config');
const {JsonRpcSocket} = require('./monitor/json-rpc-socket');
const {WalletApiServer} = require('./wallet/wallet-api-server');
const {WalletController} = require('./wallet/wallet-controller');
const {WalletLedger} = require('./wallet/wallet-ledger');

async function main() {
	const config = loadWalletServiceConfig(loadDotEnv());
	if (process.argv.includes('--check')) {
		console.log('Wallet service configuration is valid.');
		return;
	}

	const rpc = new JsonRpcSocket(config.ethereumWsUrl);
	const ledger = new WalletLedger({file: config.walletStateFile});
	const controller = new WalletController({
		rpc,
		ledger,
		from: config.walletFrom,
		confirmations: config.walletConfirmations,
		allowedChainIds: config.walletAllowedChainIds,
		withdrawalAllowlist: config.walletWithdrawalAllowlist,
		assetLimits: config.walletAssetLimits,
	});
	const monitor = new BlockMonitor({
		rpc,
		addressStore: new AddressStore({initial: [config.walletFrom]}),
		maxCatchupBlocks: 50,
		onAlert: message => console.log(message),
	});
	const server = new WalletApiServer({
		controller,
		ledger,
		token: config.walletOperatorToken,
		host: config.walletHost,
		port: config.walletPort,
	});

	monitor.on('block', block => {
		controller.processBlock(block).catch(err => console.warn(`Wallet ledger error: ${err.message}`));
	});
	monitor.on('warning', err => console.warn(err.message));
	rpc.on('connected', () => console.log('Ethereum WebSocket connected.'));
	monitor.start();
	const address = await server.start();
	console.log(`Wallet service listening at ${address}`);

	const shutdown = async () => {
		monitor.stop();
		await server.stop();
	};
	process.once('SIGINT', shutdown);
	process.once('SIGTERM', shutdown);
}

if (require.main === module) {
	main().catch(err => {
		console.error(err.message);
		process.exitCode = 1;
	});
}

module.exports = {main};

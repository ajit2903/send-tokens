#!/usr/bin/env node
'use strict'

const {loadDotEnv, loadTransactionPanelConfig} = require('./monitor/config');
const {JsonRpcSocket} = require('./monitor/json-rpc-socket');
const {TransactionControl} = require('./monitor/transaction-control');
const {TransactionPanelServer} = require('./monitor/transaction-panel-server');

async function main() {
	const config = loadTransactionPanelConfig(loadDotEnv());
	if (process.argv.includes('--check')) {
		console.log('Transaction panel configuration is valid.');
		return;
	}
	const rpc = new JsonRpcSocket(config.ethereumWsUrl);
	const transactionControl = new TransactionControl({
		rpc,
		enabled: config.transactionControlEnabled,
		from: config.transactionControlFrom,
		allowedActors: ['web-panel'],
		planTtlMs: config.transactionPlanTtlSeconds * 1000,
	});
	const panel = new TransactionPanelServer({
		rpc,
		transactionControl,
		token: config.transactionPanelToken,
		host: config.transactionPanelHost,
		port: config.transactionPanelPort,
	});

	rpc.on('warning', err => console.warn(err.message));
	rpc.on('connected', () => console.log('Ethereum WebSocket connected.'));
	rpc.start();
	const address = await panel.start();
	console.log(`Transaction panel listening at ${address}`);

	const shutdown = async () => {
		rpc.stop();
		await panel.stop();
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

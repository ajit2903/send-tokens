#!/usr/bin/env node
'use strict'

const {AddressStore} = require('./monitor/address-store');
const {BlockMonitor} = require('./monitor/block-monitor');
const {loadConfig} = require('./monitor/config');
const {JsonRpcSocket} = require('./monitor/json-rpc-socket');
const {SlackCommandHandler} = require('./monitor/slack-command-handler');
const {SlackSocketClient} = require('./monitor/slack-socket-client');

async function main() {
	const config = loadConfig();
	if (process.argv.includes('--check')) {
		console.log('Monitor configuration is valid.');
		return;
	}
	const addressStore = new AddressStore({
		file: config.stateFile,
		initial: config.watchAddresses,
	});
	const rpc = new JsonRpcSocket(config.ethereumWsUrl);
	const slack = new SlackSocketClient({
		appToken: config.slackAppToken,
		botToken: config.slackBotToken,
	});
	let alertChannel = config.slackChannelId;
	let warnedAboutChannel = false;
	const monitor = new BlockMonitor({
		rpc,
		addressStore,
		postEveryBlock: config.postEveryBlock,
		maxCatchupBlocks: config.maxCatchupBlocks,
		onAlert: async message => {
			if (!alertChannel) {
				if (!warnedAboutChannel) {
					console.warn('No alert channel yet. Mention the bot in a channel or set SLACK_CHANNEL_ID.');
					warnedAboutChannel = true;
				}
				return;
			}
			await slack.postMessage(alertChannel, message);
		},
	});
	const commands = new SlackCommandHandler({monitor, addressStore});

	for (const emitter of [slack, monitor, rpc])
		emitter.on('warning', err => console.warn(err.message));

	slack.on('connected', () => console.log('Slack Socket Mode connected.'));
	slack.on('disconnected', () => console.warn('Slack Socket Mode disconnected.'));
	monitor.on('ready', status => {
		console.log(`Ethereum monitor connected to chain ${status.chainId}.`);
	});
	slack.on('event', async event => {
		if (!isCommandEvent(event))
			return;
		if (!alertChannel) {
			alertChannel = event.channel;
			console.log(`Using Slack channel ${alertChannel} for Ethereum alerts.`);
		}
		try {
			const response = await commands.handle(event.text);
			await slack.postMessage(event.channel, response, event.thread_ts || event.ts);
		} catch (err) {
			await slack.postMessage(event.channel, `:warning: ${err.message}`, event.thread_ts || event.ts);
		}
	});
	slack.on('slash_command', async payload => {
		if (payload.command !== '/eth-monitor')
			return;
		if (!alertChannel) {
			alertChannel = payload.channel_id;
			console.log(`Using Slack channel ${alertChannel} for Ethereum alerts.`);
		}
		try {
			const response = await commands.handle(payload.text);
			await slack.postMessage(payload.channel_id, response);
		} catch (err) {
			await slack.postMessage(payload.channel_id, `:warning: ${err.message}`);
		}
	});

	const shutdown = () => {
		monitor.stop();
		slack.stop();
	};
	process.once('SIGINT', shutdown);
	process.once('SIGTERM', shutdown);

	slack.start();
	monitor.start();
}

function isCommandEvent(event) {
	if (!event || event.bot_id || event.subtype)
		return false;
	if (event.type === 'app_mention')
		return true;
	return event.type === 'message' && event.channel_type === 'im';
}

if (require.main === module) {
	main().catch(err => {
		console.error(err.message);
		process.exitCode = 1;
	});
}

module.exports = {isCommandEvent, main};

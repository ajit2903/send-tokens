#!/usr/bin/env node
'use strict'

const {AddressStore} = require('./monitor/address-store');
const {BlockMonitor} = require('./monitor/block-monitor');
const {loadConfig} = require('./monitor/config');
const {JsonRpcSocket} = require('./monitor/json-rpc-socket');
const {SlackCommandHandler} = require('./monitor/slack-command-handler');
const {SlackSocketClient} = require('./monitor/slack-socket-client');
const {TransactionControl} = require('./monitor/transaction-control');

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
	const transactionControl = new TransactionControl({
		rpc,
		enabled: config.transactionControlEnabled,
		from: config.transactionControlFrom,
		allowedSlackUsers: config.transactionControlSlackUsers,
		planTtlMs: config.transactionPlanTtlSeconds * 1000,
	});
	const commands = new SlackCommandHandler({monitor, addressStore, transactionControl});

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
			const response = await commands.handle(event.text, {
				userId: event.user,
				channelId: event.channel,
			});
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
			const response = await commands.handle(payload.text, {
				userId: payload.user_id,
				channelId: payload.channel_id,
			});
			await slack.postMessage(payload.channel_id, response);
		} catch (err) {
			await slack.postMessage(payload.channel_id, `:warning: ${err.message}`);
		}
	});
	slack.on('interactive', async payload => {
		try {
			await handleTransactionInteraction(payload, {transactionControl, slack});
		} catch (err) {
			const channel = interactionChannel(payload);
			if (channel)
				await slack.postMessage(channel, `:warning: ${err.message}`);
			else
				console.warn(err.message);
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

async function handleTransactionInteraction(payload, services) {
	const userId = payload.user && payload.user.id;
	if (payload.type === 'block_actions') {
		const action = payload.actions && payload.actions[0];
		if (!action)
			return;
		const channelId = interactionChannel(payload);
		const context = {userId, channelId};
		switch (action.action_id) {
		case 'tx_control_speedup':
			return services.slack.postMessage(channelId, await services.transactionControl.prepare('speedup', action.value, context));
		case 'tx_control_cancel':
			return services.slack.postMessage(channelId, await services.transactionControl.prepare('cancel', action.value, context));
		case 'tx_control_reroute':
			services.transactionControl.assertAuthorized(context);
			return services.slack.openView(payload.trigger_id, services.transactionControl.rerouteModal(action.value, channelId));
		case 'tx_control_confirm':
			return services.slack.postMessage(channelId, await services.transactionControl.confirm(action.value, context));
		case 'tx_control_discard':
			return services.slack.postMessage(channelId, services.transactionControl.discard(action.value, context));
		default:
			return;
		}
	}
	if (payload.type === 'view_submission' && payload.view && payload.view.callback_id === 'tx_control_reroute_submit') {
		const metadata = JSON.parse(payload.view.private_metadata || '{}');
		const values = payload.view.state && payload.view.state.values || {};
		const to = values.destination && values.destination.address && values.destination.address.value;
		const value = values.value && values.value.wei && values.value.wei.value;
		const context = {userId, channelId: metadata.channelId};
		return services.slack.postMessage(metadata.channelId,
			await services.transactionControl.prepare('reroute', metadata.hash, context, {to, value}));
	}
}

function interactionChannel(payload) {
	if (payload.channel && payload.channel.id)
		return payload.channel.id;
	if (payload.container && payload.container.channel_id)
		return payload.container.channel_id;
	if (payload.view && payload.view.private_metadata) {
		try {
			return JSON.parse(payload.view.private_metadata).channelId;
		} catch (err) {
			return null;
		}
	}
	return null;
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

module.exports = {handleTransactionInteraction, interactionChannel, isCommandEvent, main};

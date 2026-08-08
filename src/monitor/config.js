'use strict'

const fs = require('fs');
const path = require('path');

function loadConfig(env) {
	env = env || loadDotEnv();
	const config = {
		slackAppToken: env.SLACK_APP_TOKEN,
		slackBotToken: env.SLACK_BOT_TOKEN,
		ethereumWsUrl: env.ETHEREUM_WS_URL,
		slackChannelId: emptyToNull(env.SLACK_CHANNEL_ID),
		watchAddresses: splitList(env.WATCH_ADDRESSES),
		stateFile: path.resolve(env.MONITOR_STATE_FILE || '.send-tokens-monitor.json'),
		postEveryBlock: parseBoolean(env.POST_EVERY_BLOCK),
		maxCatchupBlocks: parsePositiveInteger(env.MAX_CATCHUP_BLOCKS, 50),
	};

	const missing = [];
	if (!config.slackAppToken)
		missing.push('SLACK_APP_TOKEN');
	if (!config.slackBotToken)
		missing.push('SLACK_BOT_TOKEN');
	if (!config.ethereumWsUrl)
		missing.push('ETHEREUM_WS_URL');
	if (missing.length)
		throw new Error(`Missing required configuration: ${missing.join(', ')}. Add it to .env or the process environment.`);
	if (!/^xapp-/.test(config.slackAppToken))
		throw new Error('SLACK_APP_TOKEN must be an app-level token beginning with xapp-.');
	if (!/^xoxb-/.test(config.slackBotToken))
		throw new Error('SLACK_BOT_TOKEN must be a bot token beginning with xoxb-.');
	if (!/^wss?:\/\//i.test(config.ethereumWsUrl))
		throw new Error('ETHEREUM_WS_URL must use ws:// or wss://.');

	return config;
}

function loadDotEnv(file=path.resolve('.env'), env=process.env) {
	let contents;
	try {
		contents = fs.readFileSync(file, 'utf8');
	} catch (err) {
		if (err.code === 'ENOENT')
			return env;
		throw err;
	}

	const parsed = {};
	for (const line of contents.split(/\r?\n/)) {
		const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
		if (!match)
			continue;
		parsed[match[1]] = parseDotEnvValue(match[2] || '');
	}
	return Object.assign(parsed, env);
}

function parseDotEnvValue(value) {
	value = value.trim();
	if (value.length >= 2 && value[0] === "'" && value[value.length - 1] === "'")
		return value.slice(1, -1);
	if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
		return value.slice(1, -1)
			.replace(/\\n/g, '\n')
			.replace(/\\r/g, '\r')
			.replace(/\\t/g, '\t')
			.replace(/\\"/g, '"')
			.replace(/\\\\/g, '\\');
	}
	return value.replace(/\s+#.*$/, '').trim();
}

function splitList(value) {
	return (value || '')
		.split(',')
		.map(item => item.trim())
		.filter(Boolean);
}

function emptyToNull(value) {
	return value && value.trim() ? value.trim() : null;
}

function parseBoolean(value) {
	return /^(1|true|yes|on)$/i.test(value || '');
}

function parsePositiveInteger(value, fallback) {
	const parsed = Number.parseInt(value, 10);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

module.exports = {
	loadDotEnv,
	loadConfig,
	parseBoolean,
	parsePositiveInteger,
	splitList,
};

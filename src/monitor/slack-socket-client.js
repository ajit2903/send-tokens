'use strict'

const EventEmitter = require('events');
const https = require('https');
const WebSocket = require('ws');

class SlackSocketClient extends EventEmitter {
	constructor(options) {
		super();
		this.appToken = options.appToken;
		this.botToken = options.botToken;
		this.WebSocket = options.WebSocket || WebSocket;
		this.https = options.https || https;
		this.socket = null;
		this.reconnectTimer = null;
		this.reconnectDelay = 1000;
		this.heartbeat = null;
		this.stopped = true;
	}

	start() {
		if (!this.stopped)
			return;
		this.stopped = false;
		this._connect();
	}

	stop() {
		this.stopped = true;
		clearTimeout(this.reconnectTimer);
		clearInterval(this.heartbeat);
		if (this.socket)
			this.socket.close();
	}

	isConnected() {
		return Boolean(this.socket && this.socket.readyState === this.WebSocket.OPEN);
	}

	async postMessage(channel, message, threadTs=null) {
		const body = typeof message === 'string' ? {text: message} : Object.assign({}, message);
		body.channel = channel;
		body.unfurl_links = false;
		body.unfurl_media = false;
		if (threadTs)
			body.thread_ts = threadTs;
		return this.apiCall('chat.postMessage', body, this.botToken);
	}

	openView(triggerId, view) {
		return this.apiCall('views.open', {trigger_id: triggerId, view}, this.botToken);
	}

	apiCall(method, body={}, token=this.botToken) {
		const payload = JSON.stringify(body);
		return new Promise((resolve, reject) => {
			const request = this.https.request({
				hostname: 'slack.com',
				path: `/api/${method}`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					'Content-Type': 'application/json; charset=utf-8',
					'Content-Length': Buffer.byteLength(payload),
				},
			}, response => {
				let data = '';
				response.setEncoding('utf8');
				response.on('data', chunk => { data += chunk; });
				response.on('end', () => {
					let parsed;
					try {
						parsed = JSON.parse(data);
					} catch (err) {
						reject(new Error(`Slack ${method} returned invalid JSON.`));
						return;
					}
					if (!parsed.ok) {
						reject(new Error(`Slack ${method} failed: ${parsed.error || response.statusCode}`));
						return;
					}
					resolve(parsed);
				});
			});
			request.on('error', reject);
			request.end(payload);
		});
	}

	async _connect() {
		if (this.stopped)
			return;
		try {
			const connection = await this.apiCall('apps.connections.open', {}, this.appToken);
			if (this.stopped)
				return;
			this.socket = new this.WebSocket(connection.url);
			this.socket.on('open', () => {
				this.reconnectDelay = 1000;
				this._startHeartbeat();
				this.emit('connected');
			});
			this.socket.on('message', data => this._handleMessage(data));
			this.socket.on('error', err => this.emit('warning', err));
			this.socket.on('close', (code, reason) => {
				clearInterval(this.heartbeat);
				this.emit('disconnected', {code, reason: reason.toString()});
				this._scheduleReconnect();
			});
		} catch (err) {
			this.emit('warning', err);
			this._scheduleReconnect();
		}
	}

	_handleMessage(data) {
		let envelope;
		try {
			envelope = JSON.parse(data.toString());
		} catch (err) {
			this.emit('warning', new Error('Slack Socket Mode returned invalid JSON.'));
			return;
		}
		if (envelope.envelope_id && this.isConnected())
			this.socket.send(JSON.stringify({envelope_id: envelope.envelope_id}));
		if (envelope.type === 'events_api' && envelope.payload && envelope.payload.event)
			this.emit('event', envelope.payload.event, envelope.payload);
		if (envelope.type === 'slash_commands' && envelope.payload)
			this.emit('slash_command', envelope.payload);
		if (envelope.type === 'interactive' && envelope.payload)
			this.emit('interactive', envelope.payload);
		if (envelope.type === 'disconnect' && envelope.reason !== 'warning' && this.socket)
			this.socket.close();
	}

	_startHeartbeat() {
		clearInterval(this.heartbeat);
		this.heartbeat = setInterval(() => {
			if (this.isConnected())
				this.socket.ping();
		}, 30000);
	}

	_scheduleReconnect() {
		if (this.stopped || this.reconnectTimer)
			return;
		const delay = this.reconnectDelay;
		this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000);
		this.emit('reconnecting', {delay});
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this._connect();
		}, delay);
	}
}

module.exports = {SlackSocketClient};

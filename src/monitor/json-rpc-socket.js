'use strict'

const EventEmitter = require('events');
const WebSocket = require('ws');

class JsonRpcSocket extends EventEmitter {
	constructor(url, options={}) {
		super();
		this.url = url;
		this.WebSocket = options.WebSocket || WebSocket;
		this.requestTimeout = options.requestTimeout || 30000;
		this.reconnectMin = options.reconnectMin || 1000;
		this.reconnectMax = options.reconnectMax || 30000;
		this.socket = null;
		this.pending = new Map();
		this.nextId = 1;
		this.reconnectDelay = this.reconnectMin;
		this.reconnectTimer = null;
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
		this._rejectPending(new Error('Ethereum WebSocket stopped.'));
		if (this.socket)
			this.socket.close();
	}

	isConnected() {
		return Boolean(this.socket && this.socket.readyState === this.WebSocket.OPEN);
	}

	request(method, params=[]) {
		if (!this.isConnected())
			return Promise.reject(new Error('Ethereum WebSocket is not connected.'));
		const id = this.nextId++;
		const payload = JSON.stringify({jsonrpc: '2.0', id, method, params});
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`Ethereum RPC request timed out: ${method}`));
			}, this.requestTimeout);
			this.pending.set(id, {resolve, reject, timer, method});
			this.socket.send(payload, err => {
				if (!err)
					return;
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err);
			});
		});
	}

	_connect() {
		if (this.stopped)
			return;
		try {
			this.socket = new this.WebSocket(this.url);
		} catch (err) {
			this.emit('warning', err);
			this._scheduleReconnect();
			return;
		}

		this.socket.on('open', () => {
			this.reconnectDelay = this.reconnectMin;
			this._startHeartbeat();
			this.emit('connected');
		});
		this.socket.on('message', data => this._handleMessage(data));
		this.socket.on('error', err => this.emit('warning', err));
		this.socket.on('close', (code, reason) => {
			clearInterval(this.heartbeat);
			this._rejectPending(new Error(`Ethereum WebSocket disconnected (${code}).`));
			this.emit('disconnected', {code, reason: reason.toString()});
			this._scheduleReconnect();
		});
	}

	_handleMessage(data) {
		let payload;
		try {
			payload = JSON.parse(data.toString());
		} catch (err) {
			this.emit('warning', new Error('Ethereum WebSocket returned invalid JSON.'));
			return;
		}
		if (payload.id !== undefined && this.pending.has(payload.id)) {
			const pending = this.pending.get(payload.id);
			clearTimeout(pending.timer);
			this.pending.delete(payload.id);
			if (payload.error)
				pending.reject(new Error(payload.error.message || `RPC error for ${pending.method}`));
			else
				pending.resolve(payload.result);
			return;
		}
		if (payload.method === 'eth_subscription' && payload.params)
			this.emit('subscription', payload.params);
	}

	_startHeartbeat() {
		clearInterval(this.heartbeat);
		this.heartbeat = setInterval(() => {
			if (this.isConnected())
				this.socket.ping();
		}, 30000);
	}

	_rejectPending(err) {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(err);
		}
		this.pending.clear();
	}

	_scheduleReconnect() {
		if (this.stopped || this.reconnectTimer)
			return;
		const delay = this.reconnectDelay;
		this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.reconnectMax);
		this.emit('reconnecting', {delay});
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this._connect();
		}, delay);
	}
}

module.exports = {JsonRpcSocket};

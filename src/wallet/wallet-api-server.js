'use strict'

const crypto = require('crypto');
const http = require('http');

const MAX_BODY_BYTES = 32 * 1024;

class WalletApiServer {
	constructor(options) {
		this.controller = options.controller;
		this.ledger = options.ledger;
		this.token = options.token;
		this.host = options.host || '127.0.0.1';
		this.port = options.port === undefined ? 8788 : options.port;
		this.server = options.server || http.createServer((request, response) => {
			this._handle(request, response).catch(err => this._error(response, err));
		});
	}

	start() {
		return new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(this.port, this.host, () => {
				this.server.removeListener('error', reject);
				resolve(this.address());
			});
		});

	}

	stop() {
		return new Promise(resolve => {
			if (!this.server.listening)
				return resolve();
			this.server.close(resolve);
		});
	}

	address() {
		const address = this.server.address();
		const host = address && address.address === '::1' ? '[::1]' : this.host;
		return `http://${host}:${address ? address.port : this.port}`;
	}

	async _handle(request, response) {
		this._securityHeaders(response);
		const url = new URL(request.url, 'http://wallet-service.local');
		if (!url.pathname.startsWith('/api/'))
			return this._json(response, 404, {error: 'Not found.'});
		if (!this._authorized(request))
			return this._json(response, 401, {error: 'Invalid operator token.'});

		if (request.method === 'GET' && url.pathname === '/api/status')
			return this._json(response, 200, await this.controller.status());
		if (request.method === 'GET' && url.pathname === '/api/deposits')
			return this._json(response, 200, {deposits: this.ledger.listDeposits()});
		if (request.method === 'GET' && url.pathname === '/api/withdrawals')
			return this._json(response, 200, {withdrawals: this.ledger.listWithdrawals()});

		if (request.method === 'POST' && url.pathname === '/api/withdrawals') {
			const body = await readJson(request);
			const withdrawal = await this.controller.createWithdrawal({
				idempotencyKey: request.headers['idempotency-key'],
				to: body.to,
				amountRaw: body.amountRaw,
				token: body.token,
			});
			return this._json(response, 201, {withdrawal});
		}

		const broadcast = url.pathname.match(/^\/api\/withdrawals\/([a-f0-9]{24})\/broadcast$/i);
		if (request.method === 'POST' && broadcast) {
			const body = await readJson(request);
			const withdrawal = await this.controller.broadcastWithdrawal(broadcast[1], body.confirmation);
			return this._json(response, 200, {withdrawal});
		}
		return this._json(response, 404, {error: 'API route not found.'});
	}

	_authorized(request) {
		const header = request.headers.authorization || '';
		const candidate = header.startsWith('Bearer ') ? header.slice(7) : '';
		const actual = Buffer.from(candidate);
		const expected = Buffer.from(this.token);
		return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
	}

	_json(response, status, payload) {
		response.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
		response.end(JSON.stringify(payload));
	}

	_error(response, err) {
		if (response.headersSent)
			return response.end();
		this._json(response, 400, {error: err.message});
	}

	_securityHeaders(response) {
		response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
		response.setHeader('Referrer-Policy', 'no-referrer');
		response.setHeader('X-Content-Type-Options', 'nosniff');
		response.setHeader('X-Frame-Options', 'DENY');
	}
}

function readJson(request) {
	return new Promise((resolve, reject) => {
		let body = '';
		request.setEncoding('utf8');
		request.on('data', chunk => {
			body += chunk;
			if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
				reject(new Error('Request body is too large.'));
				request.destroy();
			}
		});
		request.on('end', () => {
			try {
				resolve(JSON.parse(body || '{}'));
			} catch (err) {
				reject(new Error('Request body must be valid JSON.'));
			}
		});
		request.on('error', reject);
	});
}

module.exports = {WalletApiServer};

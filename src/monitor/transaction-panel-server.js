'use strict'

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ASSET_DIRECTORY = path.join(__dirname, '..', 'panel');
const MAX_BODY_BYTES = 64 * 1024;

class TransactionPanelServer {
	constructor(options) {
		this.transactionControl = options.transactionControl;
		this.rpc = options.rpc;
		this.token = options.token;
		this.host = options.host || '127.0.0.1';
		this.port = options.port === undefined ? 8787 : options.port;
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
		const url = new URL(request.url, 'http://transaction-panel.local');
		if (request.method === 'GET' && url.pathname === '/')
			return this._asset(response, 'index.html', 'text/html; charset=utf-8');
		if (request.method === 'GET' && url.pathname === '/app.js')
			return this._asset(response, 'app.js', 'application/javascript; charset=utf-8');
		if (request.method === 'GET' && url.pathname === '/styles.css')
			return this._asset(response, 'styles.css', 'text/css; charset=utf-8');

		if (!url.pathname.startsWith('/api/'))
			return this._json(response, 404, {error: 'Not found.'});
		if (!this._authorized(request))
			return this._json(response, 401, {error: 'Invalid operator token.'});

		const context = {actorId: 'web-panel', channelId: 'web-panel'};
		if (request.method === 'GET' && url.pathname === '/api/status') {
			let chainId = null;
			if (this.rpc.isConnected())
				chainId = Number.parseInt(await this.rpc.request('eth_chainId'), 16);
			return this._json(response, 200, {
				connected: this.rpc.isConnected(),
				chainId,
				control: this.transactionControl.status(),
			});
		}

		const transactionMatch = url.pathname.match(/^\/api\/transactions\/(0x[a-f0-9]{64})$/i);
		if (request.method === 'GET' && transactionMatch) {
			const details = await this.transactionControl.getDetails(transactionMatch[1], context);
			return this._json(response, 200, serializeDetails(details));
		}

		if (request.method === 'POST' && url.pathname === '/api/plans') {
			const body = await readJson(request);
			const plan = await this.transactionControl.createPlan(body.action, body.hash, context, {
				to: body.to,
				value: body.valueWei,
			});
			return this._json(response, 201, {plan: serializePlan(plan)});
		}

		const planMatch = url.pathname.match(/^\/api\/plans\/([a-f0-9]{24})(\/broadcast)?$/i);
		if (planMatch && request.method === 'POST' && planMatch[2] === '/broadcast') {
			const result = await this.transactionControl.broadcast(planMatch[1], context);
			return this._json(response, 200, {hash: result.hash, plan: serializePlan(result.plan)});
		}
		if (planMatch && request.method === 'DELETE' && !planMatch[2]) {
			this.transactionControl.discard(planMatch[1], context);
			return this._json(response, 200, {discarded: true});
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

	_asset(response, filename, contentType) {
		const contents = fs.readFileSync(path.join(ASSET_DIRECTORY, filename));
		response.writeHead(200, {'Content-Type': contentType, 'Cache-Control': 'no-store'});
		response.end(contents);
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
		response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
		response.setHeader('Referrer-Policy', 'no-referrer');
		response.setHeader('X-Content-Type-Options', 'nosniff');
		response.setHeader('X-Frame-Options', 'DENY');
		response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
	}
}

function serializeDetails(details) {
	const transaction = details.transaction;
	return {
		transaction: serializeTransaction(transaction),
		controls: details.controls,
	};
}

function serializePlan(plan) {
	return {
		id: plan.id,
		action: plan.action,
		originalHash: plan.originalHash,
		expiresAt: new Date(plan.expiresAt).toISOString(),
		transaction: serializeTransaction(plan.transaction),
	};
}

function serializeTransaction(transaction) {
	return {
		hash: transaction.hash || null,
		from: transaction.from,
		to: transaction.to,
		valueWei: quantityToDecimal(transaction.value || '0x0'),
		nonce: quantityToDecimal(transaction.nonce),
		gasLimit: transaction.gas ? quantityToDecimal(transaction.gas) : null,
		gasPriceWei: transaction.gasPrice ? quantityToDecimal(transaction.gasPrice) : null,
		maxFeePerGasWei: transaction.maxFeePerGas ? quantityToDecimal(transaction.maxFeePerGas) : null,
		maxPriorityFeePerGasWei: transaction.maxPriorityFeePerGas ? quantityToDecimal(transaction.maxPriorityFeePerGas) : null,
		input: transaction.input || '0x',
		blockNumber: transaction.blockNumber === null || transaction.blockNumber === undefined
			? null : quantityToDecimal(transaction.blockNumber),
		confirmations: transaction.confirmations || '0',
		status: transaction.blockNumber === null || transaction.blockNumber === undefined
			? 'pending' : transaction.status === '0x0' ? 'reverted' : 'mined',
	};
}

function quantityToDecimal(value) {
	if (typeof value !== 'string' || !/^0x[a-f0-9]+$/i.test(value))
		throw new Error(`Invalid hexadecimal quantity: ${value}`);
	return BigInt(value).toString(10);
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

module.exports = {
	TransactionPanelServer,
	serializeDetails,
	serializePlan,
	serializeTransaction,
};

'use strict'

const state = {
	token: sessionStorage.getItem('transactionPanelToken') || '',
	transaction: null,
	plan: null,
	statusTimer: null,
};

const byId = id => document.getElementById(id);

async function api(path, options={}) {
	const response = await fetch(path, {
		method: options.method || 'GET',
		headers: Object.assign({Authorization: `Bearer ${state.token}`}, options.body ? {'Content-Type': 'application/json'} : {}),
		body: options.body ? JSON.stringify(options.body) : undefined,
	});
	const payload = await response.json();
	if (!response.ok)
		throw new Error(payload.error || `Request failed (${response.status}).`);
	return payload;
}

function notice(message, error=false) {
	const element = byId('notice');
	element.textContent = message;
	element.classList.toggle('error', error);
	element.classList.remove('hidden');
}

function clearNotice() {
	byId('notice').classList.add('hidden');
}

async function unlock(token) {
	state.token = token;
	const status = await api('/api/status');
	sessionStorage.setItem('transactionPanelToken', token);
	byId('login-panel').classList.add('hidden');
	byId('workspace').classList.remove('hidden');
	byId('logout').classList.remove('hidden');
	renderStatus(status);
	if (!state.statusTimer) {
		state.statusTimer = setInterval(() => {
			api('/api/status').then(renderStatus).catch(() => renderStatus({connected: false, chainId: null, control: {from: '—'}}));
		}, 10000);
	}
}

function renderStatus(status) {
	const connected = Boolean(status.connected);
	byId('connection-dot').classList.toggle('online', connected);
	byId('connection-label').textContent = connected ? 'RPC connected' : 'RPC disconnected';
	byId('rpc-status').textContent = connected ? 'Connected' : 'Disconnected';
	byId('chain-id').textContent = status.chainId === null ? '—' : String(status.chainId);
	byId('signer-address').textContent = status.control.from || '—';
}

async function inspect(hash) {
	clearNotice();
	const payload = await api(`/api/transactions/${encodeURIComponent(hash)}`);
	state.transaction = payload;
	state.plan = null;
	byId('plan-card').classList.add('hidden');
	byId('reroute-card').classList.add('hidden');
	renderTransaction(payload);
}

function renderTransaction(payload) {
	const tx = payload.transaction;
	byId('transaction-card').classList.remove('hidden');
	byId('transaction-state').textContent = tx.status === 'pending' ? 'Pending transaction' : `${capitalize(tx.status)} transaction`;
	const badge = byId('state-badge');
	badge.textContent = tx.status;
	badge.className = `badge ${tx.status}`;
	byId('tx-hash').textContent = tx.hash;
	byId('tx-from').textContent = tx.from;
	byId('tx-to').textContent = tx.to || 'Contract creation';
	byId('tx-value').textContent = `${tx.valueWei} wei`;
	byId('tx-nonce').textContent = tx.nonce;
	byId('tx-confirmations').textContent = tx.confirmations;
	byId('transaction-actions').classList.toggle('hidden', !payload.controls.controllable);
	byId('transaction-guidance').textContent = guidance(payload);
}

function guidance(payload) {
	if (payload.controls.controllable)
		return 'Actions create a simulated replacement plan. Nothing broadcasts until the final typed confirmation.';
	if (payload.transaction.status !== 'pending')
		return 'Mined transactions are immutable and cannot be modified or rerouted.';
	if (!payload.controls.owned)
		return 'The configured signer does not own this transaction.';
	return 'Transaction controls are not available for this transaction.';
}

async function prepare(action, replacement={}) {
	clearNotice();
	const payload = await api('/api/plans', {
		method: 'POST',
		body: Object.assign({action, hash: state.transaction.transaction.hash}, replacement),
	});
	state.plan = payload.plan;
	byId('reroute-card').classList.add('hidden');
	renderPlan(payload.plan);
}

function renderPlan(plan) {
	const tx = plan.transaction;
	byId('plan-card').classList.remove('hidden');
	byId('plan-title').textContent = `${capitalize(plan.action)} replacement review`;
	byId('plan-action').textContent = plan.action;
	byId('plan-nonce').textContent = tx.nonce;
	byId('plan-from').textContent = tx.from;
	byId('plan-to').textContent = tx.to;
	byId('plan-value').textContent = `${tx.valueWei} wei`;
	byId('plan-gas').textContent = tx.gasLimit;
	byId('plan-fee').textContent = tx.gasPriceWei
		? `${tx.gasPriceWei} wei gas price`
		: `${tx.maxFeePerGasWei} max / ${tx.maxPriorityFeePerGasWei} priority`;
	byId('plan-expiry').textContent = `Expires ${new Date(plan.expiresAt).toLocaleTimeString()}`;
	byId('broadcast-confirmation').value = '';
	byId('broadcast').disabled = true;
	byId('plan-card').scrollIntoView({behavior: 'smooth', block: 'start'});
}

async function broadcast() {
	const payload = await api(`/api/plans/${state.plan.id}/broadcast`, {method: 'POST'});
	notice(`Replacement broadcast: ${payload.hash}. Inspect both hashes until one is mined.`);
	state.plan = null;
	byId('plan-card').classList.add('hidden');
}

async function discard() {
	await api(`/api/plans/${state.plan.id}`, {method: 'DELETE'});
	state.plan = null;
	byId('plan-card').classList.add('hidden');
	notice('Replacement plan discarded. Nothing was broadcast.');
}

function capitalize(value) {
	return value ? value[0].toUpperCase() + value.slice(1) : '';
}

function run(task) {
	Promise.resolve().then(task).catch(err => notice(err.message, true));
}

byId('login-form').addEventListener('submit', event => {
	event.preventDefault();
	run(() => unlock(byId('operator-token').value));
});
byId('logout').addEventListener('click', () => {
	sessionStorage.removeItem('transactionPanelToken');
	window.location.reload();
});
byId('lookup-form').addEventListener('submit', event => {
	event.preventDefault();
	run(() => inspect(byId('transaction-hash').value.trim()));
});
byId('speedup').addEventListener('click', () => run(() => prepare('speedup')));
byId('cancel-transaction').addEventListener('click', () => run(() => prepare('cancel')));
byId('reroute').addEventListener('click', () => byId('reroute-card').classList.remove('hidden'));
byId('close-reroute').addEventListener('click', () => byId('reroute-card').classList.add('hidden'));
byId('reroute-form').addEventListener('submit', event => {
	event.preventDefault();
	run(() => prepare('reroute', {
		to: byId('reroute-to').value.trim(),
		valueWei: byId('reroute-value').value.trim(),
	}));
});
byId('broadcast-confirmation').addEventListener('input', event => {
	byId('broadcast').disabled = event.target.value !== 'BROADCAST';
});
byId('broadcast').addEventListener('click', () => run(broadcast));
byId('discard').addEventListener('click', () => run(discard));

if (state.token)
	run(() => unlock(state.token));

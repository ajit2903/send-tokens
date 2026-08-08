'use strict'

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

class WalletLedger {
	constructor(options={}) {
		this.file = options.file || null;
		this.now = options.now || (() => new Date());
		this.createId = options.createId || (() => crypto.randomBytes(12).toString('hex'));
		this.state = {version: 1, deposits: [], withdrawals: [], sync: emptySyncState()};
		this._load();
	}

	listDeposits() {
		return this.state.deposits.map(copyRecord);
	}

	listWithdrawals() {
		return this.state.withdrawals.map(copyRecord);
	}

	getSyncState() {
		return copyRecord(this.state.sync);
	}

	updateSyncState(block) {
		this.state.sync = {
			lastScannedBlock: block.number,
			lastScannedHash: block.hash,
		};
		this._persist();
		return this.getSyncState();
	}

	getWithdrawal(id) {
		const withdrawal = this.state.withdrawals.find(item => item.id === id);
		return withdrawal ? copyRecord(withdrawal) : null;
	}

	recordDeposit(input) {
		const key = depositKey(input);
		const existing = this.state.deposits.find(item => item.key === key);
		if (existing)
			return copyRecord(existing);
		const timestamp = this.now().toISOString();
		const deposit = {
			id: this.createId(),
			key,
			asset: input.asset,
			txHash: input.txHash,
			logIndex: input.logIndex === undefined ? null : input.logIndex,
			from: input.from,
			to: input.to,
			amountRaw: input.amountRaw,
			blockNumber: input.blockNumber,
			blockHash: input.blockHash,
			confirmations: 1,
			status: 'pending',
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		this.state.deposits.push(deposit);
		this._persist();
		return copyRecord(deposit);
	}

	updateDeposit(id, changes) {
		const deposit = this.state.deposits.find(item => item.id === id);
		if (!deposit)
			throw new Error(`Unknown deposit: ${id}`);
		Object.assign(deposit, changes, {updatedAt: this.now().toISOString()});
		this._persist();
		return copyRecord(deposit);
	}

	createWithdrawal(input) {
		const existing = this.state.withdrawals.find(item => item.idempotencyKey === input.idempotencyKey);
		if (existing) {
			if (!sameWithdrawal(existing, input))
				throw new Error('Idempotency key was already used for a different withdrawal.');
			return copyRecord(existing);
		}
		const timestamp = this.now().toISOString();
		const withdrawal = {
			id: this.createId(),
			idempotencyKey: input.idempotencyKey,
			asset: input.asset,
			from: input.from,
			to: input.to,
			amountRaw: input.amountRaw,
			chainId: input.chainId,
			transaction: input.transaction,
			status: 'planned',
			txHash: null,
			error: null,
			createdAt: timestamp,
			updatedAt: timestamp,
		};
		this.state.withdrawals.push(withdrawal);
		this._persist();
		return copyRecord(withdrawal);
	}

	updateWithdrawal(id, changes) {
		const withdrawal = this.state.withdrawals.find(item => item.id === id);
		if (!withdrawal)
			throw new Error(`Unknown withdrawal: ${id}`);
		Object.assign(withdrawal, changes, {updatedAt: this.now().toISOString()});
		this._persist();
		return copyRecord(withdrawal);
	}

	_load() {
		if (!this.file || !fs.existsSync(this.file))
			return;
		const payload = JSON.parse(fs.readFileSync(this.file, 'utf8'));
		if (!payload || payload.version !== 1 || !Array.isArray(payload.deposits) || !Array.isArray(payload.withdrawals))
			throw new Error(`Invalid wallet state file: ${this.file}`);
		this.state = Object.assign(payload, {sync: normalizeSyncState(payload.sync)});
	}

	_persist() {
		if (!this.file)
			return;
		const directory = path.dirname(this.file);
		fs.mkdirSync(directory, {recursive: true});
		const temporary = `${this.file}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, `${JSON.stringify(this.state, null, 2)}\n`, {encoding: 'utf8', mode: 0o600});
		fs.renameSync(temporary, this.file);
	}
}

function emptySyncState() {
	return {lastScannedBlock: null, lastScannedHash: null};
}

function normalizeSyncState(value) {
	if (!value)
		return emptySyncState();
	if (value.lastScannedBlock === null && value.lastScannedHash === null)
		return emptySyncState();
	if (!Number.isSafeInteger(value.lastScannedBlock) || value.lastScannedBlock < 0 ||
		typeof value.lastScannedHash !== 'string' || !/^0x[a-f0-9]{64}$/i.test(value.lastScannedHash))
		throw new Error('Invalid wallet sync cursor.');
	return {
		lastScannedBlock: value.lastScannedBlock,
		lastScannedHash: value.lastScannedHash,
	};
}

function depositKey(input) {
	return input.asset === 'native'
		? `${input.txHash.toLowerCase()}:native`
		: `${input.txHash.toLowerCase()}:${input.asset.toLowerCase()}:${input.logIndex}`;
}

function sameWithdrawal(existing, input) {
	return existing.asset === input.asset && existing.from === input.from &&
		existing.to === input.to && existing.amountRaw === input.amountRaw &&
		existing.chainId === input.chainId;
}

function copyRecord(value) {
	return JSON.parse(JSON.stringify(value));
}

module.exports = {WalletLedger};

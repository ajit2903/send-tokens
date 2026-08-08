'use strict'

const fs = require('fs');
const path = require('path');

class AddressStore {
	constructor(options={}) {
		this.file = options.file || null;
		this.addresses = new Set();
		this._load();
		for (const address of options.initial || [])
			this.addresses.add(normalizeAddress(address));
	}

	list() {
		return Array.from(this.addresses).sort();
	}

	has(address) {
		return this.addresses.has(normalizeAddress(address));
	}

	add(address) {
		const normalized = normalizeAddress(address);
		const changed = !this.addresses.has(normalized);
		this.addresses.add(normalized);
		if (changed)
			this._persist();
		return changed;
	}

	remove(address) {
		const changed = this.addresses.delete(normalizeAddress(address));
		if (changed)
			this._persist();
		return changed;
	}

	_load() {
		if (!this.file || !fs.existsSync(this.file))
			return;
		const payload = JSON.parse(fs.readFileSync(this.file, 'utf8'));
		if (!Array.isArray(payload.addresses))
			throw new Error(`Invalid monitor state file: ${this.file}`);
		for (const address of payload.addresses)
			this.addresses.add(normalizeAddress(address));
	}

	_persist() {
		if (!this.file)
			return;
		const directory = path.dirname(this.file);
		fs.mkdirSync(directory, {recursive: true});
		const temporary = `${this.file}.${process.pid}.tmp`;
		const payload = `${JSON.stringify({addresses: this.list()}, null, 2)}\n`;
		fs.writeFileSync(temporary, payload, {encoding: 'utf8', mode: 0o600});
		fs.renameSync(temporary, this.file);
	}
}

function normalizeAddress(address) {
	if (typeof address !== 'string' || !/^0x[a-f0-9]{40}$/i.test(address.trim()))
		throw new Error(`Invalid Ethereum address: ${address}`);
	return address.trim().toLowerCase();
}

function addressTopic(address) {
	return `0x${normalizeAddress(address).slice(2).padStart(64, '0')}`;
}

function topicAddress(topic) {
	if (typeof topic !== 'string' || !/^0x[a-f0-9]{64}$/i.test(topic))
		return null;
	return `0x${topic.slice(-40).toLowerCase()}`;
}

module.exports = {
	AddressStore,
	addressTopic,
	normalizeAddress,
	topicAddress,
};

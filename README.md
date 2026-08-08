[![build status](https://travis-ci.org/merklejerk/send-tokens.svg?branch=master)](https://travis-ci.org/merklejerk/send-tokens)
[![npm package](https://badge.fury.io/js/send-tokens.svg)](https://www.npmjs.com/package/send-tokens)

# send-tokens
A simple CLI tool (and library) for sending Ethereum ERC20 tokens using any of the following:

- A wallet's private key
- A keystore file
- An HD wallet mnemonic phrase
- A provider (node) wallet address

For the ether version of this package, check out
[send-ether](https://github.com/merklejerk/send-ether).

## Slack Socket Mode Block Monitor

The optional Slack monitor watches Ethereum block headers over WebSocket and
keeps operational commands inside Slack. It is read-only by default and never
accepts private keys or mnemonics through Slack. An optional, explicitly gated
transaction-control panel can ask a signer-capable Ethereum RPC to replace a
pending transaction owned by its configured account.

It can:

- reconnect to Slack and Ethereum WebSockets automatically;
- alert on native and ERC20 activity for watched public addresses;
- catch up after short provider disconnects;
- warn about chain reorganizations;
- inspect blocks and transaction confirmations from Slack;
- simulate and review pending transaction speed-up, cancellation, and reroute
  replacements before a separate confirmation; and
- optionally post a summary for every block.

### Slack setup

1. Create a Slack app from `slack-app-manifest.yml` and install it to the
   workspace. If the app already exists, update its manifest so the
   `/eth-monitor` command and `commands` scope are installed.
2. Create an app-level token with the `connections:write` scope.
3. Invite the installed app to the Slack channel that will receive alerts.
4. Copy `.env.example` to `.env` and fill in the app token, bot token, and an
   Ethereum WebSocket provider URL. Never commit `.env`.
5. Validate the configuration and start the monitor. The monitor loads `.env`
   automatically; existing process environment variables take precedence:

```bash
npm install
npm run monitor:check
npm run monitor
```

Set `SLACK_CHANNEL_ID` for automatic alerts. If it is empty, the first channel
that mentions the bot becomes the alert channel for the current process. Direct
messages also work. `WATCH_ADDRESSES` accepts comma-separated public wallet
addresses; Slack `watch` and `unwatch` commands persist subsequent changes to
the ignored `MONITOR_STATE_FILE`.

The Ethereum provider must support WebSocket JSON-RPC, `eth_subscribe`,
`eth_getBlockByHash`, `eth_getBlockByNumber`, and `eth_getLogs`.

### Slack commands

Run `/eth-monitor <command>`, mention the bot in a channel, or message it
directly:

```text
status
blocks on
blocks off
watch 0x...
unwatch 0x...
list
block latest
block 12345678
tx 0x...
help
```

`tx <hash>` opens a Block Kit transaction panel. Mined transactions are
immutable and remain inspection-only. For a pending transaction owned by the
configured signer, authorized users see **Speed up**, **Reroute**, and
**Cancel transaction** actions. Every action:

1. reuses the original nonce and raises its fee by at least 12.5%;
2. estimates gas and simulates the replacement;
3. creates a five-minute plan bound to the initiating Slack user; and
4. requires a second **Confirm & broadcast** click.

To enable the panel, set these values in the monitor environment:

```bash
TRANSACTION_CONTROL_ENABLED=true
TRANSACTION_CONTROL_FROM=0xYourSignerAddress
TRANSACTION_CONTROL_SLACK_USERS=U01234567,U07654321
TRANSACTION_PLAN_TTL_SECONDS=300
```

The Ethereum RPC must manage `TRANSACTION_CONTROL_FROM` and support
`eth_sendTransaction`; this process does not accept a raw signing key. Use a
restricted signer/RPC policy that only permits the intended chain and account.
Replacement is best-effort: the original can still win the race, and broadcast
does not mean mined. Inspect both hashes until one is included.

### Browser transaction console

For a full operator page, run the standalone browser console. It does not
appear inside the Blockscout developer dashboard: that site reports PRO API
usage and billing, while this service controls your configured signer.

Add these values to the gitignored `.env` file:

```bash
ETHEREUM_WS_URL=wss://your-signer-capable-ethereum-provider
TRANSACTION_CONTROL_ENABLED=true
TRANSACTION_CONTROL_FROM=0xYourSignerAddress
TRANSACTION_PANEL_TOKEN=a-random-secret-with-at-least-32-characters
TRANSACTION_PANEL_HOST=127.0.0.1
TRANSACTION_PANEL_PORT=8787
```

Generate the operator token locally with `openssl rand -hex 32`, then validate
and start the console:

```bash
npm run panel:check
npm run panel
```

Open `http://127.0.0.1:8787` and enter the operator token. The page provides
transaction lookup, pending-state and ownership checks, speed-up, cancellation,
native-ETH reroute, fee review, simulation, expiring plans, and a typed
`BROADCAST` confirmation. It binds only to loopback. For remote access, keep
the application on loopback and place an authenticated TLS reverse proxy in
front of it.

The Blockscout `web3-dev` skill and a `BLOCKSCOUT_PRO_API_KEY` can enrich future
read-only explorer views, but they are not a signing mechanism and are not
required for this transaction console.

### Main-wallet deposit and withdrawal service

The optional wallet service tracks confirmed native-ETH and ERC-20 deposits to
one wallet and provides a guarded API for native-ETH and ERC-20 withdrawals.
It is testnet-first and is not a replacement for a production custody platform,
double-entry customer ledger, HSM, policy engine, or independent security
review.

The service never accepts a raw private key. Its Ethereum WebSocket RPC must
expose `WALLET_FROM` through `eth_accounts` and sign `eth_sendTransaction`
requests. Start with a dedicated Sepolia wallet that you control. Do not use a
third-party builder, exchange, or contract address as `WALLET_FROM`.

Configure the gitignored `.env` file:

```bash
ETHEREUM_WS_URL=wss://your-sepolia-signer-capable-provider
WALLET_FROM=0xYourDedicatedSepoliaWallet
WALLET_OPERATOR_TOKEN=a-random-secret-with-at-least-32-characters
WALLET_HOST=127.0.0.1
WALLET_PORT=8788
WALLET_STATE_FILE=.send-tokens-wallet.json
WALLET_CONFIRMATIONS=12
WALLET_POLL_INTERVAL_SECONDS=15
WALLET_MAX_CATCHUP_BLOCKS=500
WALLET_ALLOWED_CHAIN_IDS=11155111
WALLET_ALLOW_MAINNET=false
WALLET_WITHDRAWAL_ALLOWLIST=0xApprovedDestination
WALLET_ASSET_LIMITS=native:10000000000000000,0xTokenAddress:1000000
```

Limits and API amounts use integer raw units: wei for native ETH and the
token's smallest unit for ERC-20 assets. Generate the operator token locally
with `openssl rand -hex 32`, then validate and start:

```bash
npm run wallet:check
npm run wallet
```

The API binds to loopback and requires `Authorization: Bearer <token>` on every
request. In addition to the live WebSocket subscription, the service pulls the
latest block every `WALLET_POLL_INTERVAL_SECONDS`. Its persisted scan cursor
resumes missed blocks after a restart in batches of `WALLET_MAX_CATCHUP_BLOCKS`.
Deposits are idempotent and move from `pending` to `confirmed` only after the
configured confirmation depth and a canonical successful receipt check:

```bash
curl -H "Authorization: Bearer $WALLET_OPERATOR_TOKEN" \
  http://127.0.0.1:8788/api/deposits
```

Creating a withdrawal only produces a durable plan. `Idempotency-Key` prevents
the same customer operation from being created twice, destinations must be
allowlisted, and the amount must be within its asset limit:

```bash
curl -X POST \
  -H "Authorization: Bearer $WALLET_OPERATOR_TOKEN" \
  -H "Idempotency-Key: customer-order-1234" \
  -H "Content-Type: application/json" \
  -d '{"to":"0xApprovedDestination","amountRaw":"1000000000000000"}' \
  http://127.0.0.1:8788/api/withdrawals
```

For an ERC-20 withdrawal, add `"token":"0xTokenAddress"`. Review the returned
transaction, then explicitly broadcast the 24-character withdrawal ID:

```bash
curl -X POST \
  -H "Authorization: Bearer $WALLET_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"confirmation":"BROADCAST"}' \
  http://127.0.0.1:8788/api/withdrawals/0123456789abcdef01234567/broadcast
```

The state file is written atomically with owner-only permissions. Back it up
securely, reconcile `broadcasting` or `failed` withdrawals manually before any
retry, and never use this service with real funds until operational controls,
monitoring, backups, HSM-backed signing, and an external security review are in
place. Ethereum mainnet is rejected unless chain ID `1` is explicitly listed
and `WALLET_ALLOW_MAINNET=true` is also set.

`POST_EVERY_BLOCK=false` is the safe default because posting every Ethereum
block can be noisy. Use `/eth-monitor blocks on` to enable the live all-block
feed for the current monitor process and `/eth-monitor blocks off` to disable
it. Wallet activity and warnings are still posted immediately.


### Migrating from 1.x:
Token amounts are now in **whole** units, by default, which is defined by the number
of decimal places a token contract supports. This means sending `100.123` tokens
with a token that supports 18 decimal places, will actually send
`100.123 * 10^18` of the smallest unit of that token. This behavior can be
overridden with the `--decimals` option.

### Contents

- [Installation](#installation)
- [Examples](#examples)
- [All Options](#all-options)
- [JSON Logs](#json-logs)
- [ENS Names](#ens-names)
- [Library Usage](#library-usage)

## Installation
```bash
npm install -g send-tokens
# or
yarn global add send-tokens
```

## Examples
```bash
# Address of token contract. May also be an ENS name.
TOKEN='0x1658164265555FA310d20bC601Dd32e9b996A436'
# Recipient of tokens. May also be an ENS name.
DST='0x0420DC92A955e3e139b52142f32Bd54C6D46c023'
# Sending wallet's private key.
PRIVATE_KEY='0x52c251b9e04740157471a724e9a3210b83fac5834b29c89d5bd57661bd2a7057'
# Sending wallet's HD mnemonic.
MNEMONIC='butter crepes sugar flour eggs milk ...'

# Send 100.53 WHOLE tokens to an address,
# on the mainnet, using a wallet's private key
$ send-tokens --key $PRIVATE_KEY $TOKEN $DST 100.53

# Send 32 of the smallest units of a token to an address, on ropsten,
# using an HD wallet mnemonic
$ send-tokens --network ropsten --mnemonic "$MNEMONIC" $TOKEN $DST 32 -d 0

# Send 99 WHOLE tokens to an address, on the mainnet,
# using a keystore file.
$ send-tokens --keystore './path/to/keystore.json' --password 'secret' $TOKEN $DST 99

# Send 64.3163512 WHOLE tokens to an address, on the provider's network,
# using the provider's default wallet, and wait for 3 confirmations.
$ send-tokens --provider 'http://localhost:8545' --confirmations 3 $TOKEN $DST 64.3163512
```

## All Options
```
$ send-tokens --help
Usage: send-tokens [options] <token> <to> <amount>

Options:

  -v, --version               output the version number
  -d, --decimals <n>          decimal places amount is expressed in (default: max token supports)
  -k, --key <hex>             sending wallet's private key
  -f, --key-file <file>       sending wallet's private key file
  -s, --keystore-file <file>  sending wallet's keystore file
  --password <password        keystore file password
  -m, --mnemonic <phrase>     sending wallet's HD wallet phrase
  --mnemonic-index <n>        sending wallet's HD wallet account index (default: 0)
  -a, --account <hex>         sending wallet's account address (provider wallet)
  -c, --confirmations <n>     number of confirmations to wait for before returning (default: 0)
  -p, --provider <uri>        provider URI
  -n, --network <name>        network name
  -G, --gas-price <gwei>      explicit gas price, in gwei (e.g., 20)
  -l, --log <file>            append a JSON log to a file
  --no-confirm                bypass confirmation
  -h, --help                  output usage information

```

## JSON Logs
If you pass the `--log` option, a JSON object describing the transfer
will be appended to a file when the transaction is mined, one object per line.

##### Log Entries
Log entries follow this structure:
```js
{
   // Unique transfer ID to identify related logs.
   id: '88fdd8a4b8084c36',
   // UNIX time.
   time: 1532471209842,
   // Address of token contract.
   token: '0x1658164265555FA310d20bC601Dd32e9b996A436',
   // Address of sender.
   from: '0x0420DC92A955e3e139b52142f32Bd54C6D46c023',
   // Address of recipient.
   to: '0x2621Ea417659Ad69BAE66AF05eBE5788e533E5e8',
   // Amount of tokens sent (in weis).
   amount: '20',
   // Transaction ID of transfer.
   txId: '0xd9255f8365305ebffd77cb30d09f82745eaa232e42739f5fc2788fa46f1347e3',
   // Block number where the transfer was mined.
   block: 4912040,
   // Gas used.
   gas: 40120
}
```

## ENS Names
Anywhere you can pass an address, you can also pass an ENS name, like
`'ethereum.eth'`, and the it will automatically be resolved to a real
address.

ENS resolution only works on the mainnet, rinkeby, and ropsten, and the name
must be fully registered with the ENS contract and a resolver.


## Library Usage
The `send-tokens` package can be used as a library through the `sendTokens()`
function.

`sendTokens()` asynchronously resolves to a
[transaction receipt](https://web3js.readthedocs.io/en/1.0/web3-eth.html#eth-gettransactionreceipt-return)
once the transaction has been mined (or confirmed, if the
`confirmations` option is > 0).

#### sendTokens() Examples

```js
const {sendTokens} = require('send-tokens');
// Address of token contract.
const TOKEN_ADDRESS = '0x1658164265555FA310d20bC601Dd32e9b996A436';
// Recipient of tokens.
const RECIPIENT = '0x0420DC92A955e3e139b52142f32Bd54C6D46c023';

// Sending wallet's private key.
const PRIVATE_KEY = '0x52c251b9e04740157471a724e9a3210b83fac5834b29c89d5bd57661bd2a7057';
// Send 100 WHOLE tokens of tokens to someone using a private key and wait for
// it to be mined.
let receipt = await sendTokens(TOKEN_ADDRESS, RECIPIENT, '100',
  {key: PRIVATE_KEY});

// Sending wallet's mnemonic.
const MNEMONIC = 'butter crepes sugar flour eggs milk ...';
// Send 100.312 WHOLE tokens to someone using a (BIP39) mnemonic phrase
// and wait for it to be mined and confirmed 3 times.
receipt = await sendTokens(TOKEN_ADDRESS, RECIPIENT, '100.312',
  {mnemonic: MNEMONIC, confirmations: 3});

// Sending wallet's keystore file contents as a string.
const KEYSTORE = '{...}';
// Keystore password.
const PASSWORD = 'secret';
// Send 32 of the smallest unit of tokens to someone using a keystore file,
// print the transaction ID when it's available, and wait for it to be mined.
receipt = await sendTokens(TOKEN_ADDRESS, RECIPIENT, '32', {
    keystore: KEYSTORE,
    password: PASSWORD,
    decimals: 0,
    onTxId: console.log
  });
```

#### Full sendTokens() Options

```js
const {sendTokens} = require('send-tokens');
// Send TOKEN_AMOUNT tokens to RECIPIENT via the token contract at
// TOKEN_ADDRESS.
{tx: Object} = async sendTokens(
  // Address of token contract.
  // Should be a hex string ('0x...')
  TOKEN_ADDRESS: String,
  // Address of recipient.
  // Should be a hex string ('0x...')
  RECIPIENT: String,
  // Amount of tokens to send. Units depend on `decimals` option.
  // Should be a base-10 decimal string (e.g., '1234.56').
  TOKEN_AMOUNT: String,
  // Options object
  {
    // Suppress output.
    quiet: Boolean,
    // If specified, append to a JSON log file at this path.
    log: String,
    // Call this function, passing the transaction hash/ID of the transaction
    // once it becomes available (transaction is posted to the blockchain but
    // not yet mined).
    onTxId: Function,
    // Decimal places of token amount.
    // E.g., 18 for 18 decimal places, 0 for smallest units.
    // Defaults to maximum decimal places supported by token contract.
    decimals: Number,
    // If connecting to a custom provider (e.g., a private node), this
    // can be the set to the address of an unlocked wallet on the provider
    // from which to send the tokens.
    account: String,
    // Hex-encoded 32-byte private key of sender (e.g., '0x1234...').
    key: String,
    // BIP39 mnemonic phrase of sender.
    mnemonic: String,
    // Sender's Mnemonic account index. Defaults to 0.
    mnemonicIndex: Number,
    // Sender's JSON-encoded keystore file contents.
    keystore: String,
    // Sender's keystore file path.
    keystoreFile: String,
    // Keystore password.
    password: String,
    // Ethereum network to use. May be 'main', 'ropsten', 'rinkeby', or 'kovan'.
    // Defaults to 'main',
    network: String,
    // Gas price for the transaction.
    // Should be a number in gweis.
    // Defaults to current network gas price.
    gasPrice: Number,
    // Number of confirmations to wait for after the transaction is mined.
    // Maximum of 12. Defaults to 0 (no confirmations).
    confirmations: Number,
    // Infura API key to use.
    infuraKey: String,
    // Custom provider. May either be a URI (e.g., http://localhost:8545) or
    // a Provider object from Web3.
    provider: String | Object,
    // Custom web3 object.
    web3: Object
  });
```

#### toWallet()
Another exposed library function is `toWallet()`, which returns an address
& private key pair from a private key, mnemonic, or keystore. Below are the
full options.

```js
const {toWallet} = require('send-tokens');
// Convert a private key, mnemonic, or keystore to an address and private-key
// pair object. Both fields will be a hex-encoded string.
{address: String, key: String} = toWallet({
    // Hex-encoded 32-byte private key of sender (e.g., '0x1234...').
    key: String,
    // BIP39 mnemonic phrase.
    mnemonic: String,
    // Mnemonic account index. Defaults to 0.
    mnemonicIndex: Number,
    // JSON-encoded keystore file contents.
    keystore: String,
    // Keystore password (if `keystore` is passed).
    password: String
  });
```

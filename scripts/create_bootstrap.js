// Builds a full chain snapshot (bootstrap.tar.zst) from the coin data directory.
// Only the data a new node needs to start normally without -reindex is included:
// blocks, chainstate, evodb, indexes (masternodes require txindex) and peers.dat.
// Wallets, config, logs and node-specific state are never part of the archive.
//
// evodb holds thousands of nearly identical masternode list snapshots. zstd with a
// 128 MB window finds the repetitions across files, which makes the archive less
// than half the size of a zip file.
//
// Usage:
//   node scripts/create_bootstrap.js build     -> pack into bootstrap.tar.zst.tmp (daemon MUST be stopped)
//   node scripts/create_bootstrap.js finalize  -> test archive, check for wallet/config, publish (daemon may run)
//   node scripts/create_bootstrap.js           -> both (daemon must be stopped)
// See scripts/bootstrap-cron.sh, which restarts the daemon between the two phases.
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const settings = require('../lib/settings');

const phase = process.argv[2] || 'all';
const coinDataDir = (settings.bootstrap_page && settings.bootstrap_page.coin_data_dir) || '';
const outputDir = path.join(path.dirname(__dirname), 'public', 'downloads');
const outputFile = path.join(outputDir, 'bootstrap.tar.zst');
const tmpFile = outputFile + '.tmp';
const metaFile = path.join(outputDir, 'bootstrap-meta.json');

// everything a new node needs, nothing else is ever added to the archive
const requiredItems = ['blocks', 'chainstate', 'evodb', 'indexes'];
const optionalItems = ['peers.dat'];

const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
// pipefail makes sure that an error in any part of the pipeline is detected
const run = (cmd, options) => execSync(`set -o pipefail; ${cmd}`, { shell: '/bin/bash', ...options });

function fail(msg) {
  console.error(msg);
  if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  process.exit(1);
}

function build() {
  if (!coinDataDir) fail('Error: bootstrap_page.coin_data_dir is not configured in settings.json');
  requiredItems.forEach(item => {
    if (!fs.existsSync(path.join(coinDataDir, item))) fail(`Error: ${item}/ directory not found in ${coinDataDir}`);
  });
  if (fs.existsSync(path.join(coinDataDir, 'sccd.pid'))) fail('Error: daemon appears to be running (sccd.pid present) - stop it first');

  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);

  const items = requiredItems.concat(optionalItems.filter(item => fs.existsSync(path.join(coinDataDir, item))));
  // 27 is the largest window that can be extracted without extra options
  // 4 threads with a fixed job size keep the memory usage at about 1 GB
  const cmd = `tar -cf - -C ${q(coinDataDir)} --owner=0 --group=0 --numeric-owner --exclude=LOCK --exclude=.lock ${items.join(' ')} | zstd -q -9 --long=27 -T4 -B128MiB -o ${q(tmpFile)}`;

  console.log(`Creating bootstrap from ${coinDataDir} ...`);
  try { run(cmd, { stdio: 'inherit' }); } catch (e) { fail(e.message); }
}

function finalize() {
  if (!fs.existsSync(tmpFile)) fail(`Error: ${tmpFile} not found - run build first`);
  try {
    console.log('Testing archive ...');
    // reading the whole archive also verifies the zstd checksum
    const list = run(`zstd -dc ${q(tmpFile)} | tar -tf -`, { maxBuffer: 64 * 1024 * 1024 }).toString().split('\n').filter(Boolean);
    const found = new Set(list.map(name => name.split('/')[0]));
    const unexpected = [...found].filter(item => !requiredItems.concat(optionalItems).includes(item));
    const missing = requiredItems.filter(item => !found.has(item));

    if (unexpected.length > 0 || list.some(name => /(^|\/)wallet[^/]*$|\.conf$/.test(name)))
      throw new Error(`unexpected files found in archive (${unexpected.join(', ')}) - aborting`);
    if (missing.length > 0)
      throw new Error(`archive is missing ${missing.join(', ')} - aborting`);
  } catch (e) { fail(e.message); }

  fs.chmodSync(tmpFile, 0o644);
  fs.renameSync(tmpFile, outputFile);

  const stats = fs.statSync(outputFile);
  fs.writeFileSync(metaFile, JSON.stringify({
    generated: Date.now(),
    size: stats.size,
    filename: path.basename(outputFile),
    contents: 'full'
  }, null, 2));
  console.log(`Bootstrap saved: ${outputFile} (${(stats.size / 1024 / 1024).toFixed(1)} MB)`);
}

if (phase === 'build') build();
else if (phase === 'finalize') finalize();
else { build(); finalize(); }

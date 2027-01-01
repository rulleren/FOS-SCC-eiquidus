// Collects the data shown on the mempool page. The result is shared by all visitors and refreshed at most once per cache_seconds
const async = require('async');
const settings = require('./settings');
const lib = require('./explorer');

// names of the special transaction types (nType) that can wait in the mempool
const tx_types = {
  1: 'Masternode registration',
  2: 'Masternode service update',
  3: 'Masternode registrar update',
  4: 'Masternode revocation'
};

const avg_block_span = 100;
let cached = null;
let cached_at = 0;
let waiting = [];
let tx_cache = new Map();
let block_cache = new Map();
let avg_cache = { hash: null, seconds: null };

function is_object(value) {
  return value != null && typeof value === 'object';
}

// look up a block by height and remember it by hash, so a reorganised block is never reused
function get_block_info(height, cb) {
  lib.get_blockhash(height, function(hash) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash))
      return cb(null);

    if (block_cache.has(hash))
      return cb(block_cache.get(hash));

    lib.get_block(hash, function(block) {
      if (!is_object(block) || !Array.isArray(block.tx))
        return cb(null);

      const info = { height: block.height, hash: block.hash, time: block.time, size: block.size, tx_count: block.tx.length };

      block_cache.set(hash, info);

      return cb(info);
    });
  });
}

function get_blocks(blockcount, cb) {
  const heights = [];

  for (let h = blockcount; h >= 0 && heights.length < settings.mempool_page.block_count; h--)
    heights.push(h);

  async.mapLimit(heights, 4, function(height, next) {
    get_block_info(height, function(info) {
      next(null, info);
    });
  }, function(err, blocks) {
    blocks = blocks.filter(b => b != null);

    // forget blocks that are no longer shown
    const keep = new Set(blocks.map(b => b.hash));
    block_cache.forEach((value, hash) => { if (!keep.has(hash)) block_cache.delete(hash); });

    const tip = blocks[0];

    if (tip == null || tip.height <= avg_block_span)
      return cb(blocks, null);

    if (avg_cache.hash === tip.hash)
      return cb(blocks, avg_cache.seconds);

    get_block_info(tip.height - avg_block_span, function(old_block) {
      if (old_block == null)
        return cb(blocks, null);

      block_cache.delete(old_block.hash);
      avg_cache = { hash: tip.hash, seconds: Math.round((tip.time - old_block.time) / avg_block_span) };

      return cb(blocks, avg_cache.seconds);
    });
  });
}

function get_txs(entries, cb) {
  // newest first
  const ids = Object.keys(entries).sort((a, b) => entries[b].time - entries[a].time);

  // forget txs that have left the mempool
  tx_cache.forEach((value, txid) => { if (entries[txid] == null) tx_cache.delete(txid); });

  async.mapLimit(ids.slice(0, settings.mempool_page.max_items), 4, function(txid, next) {
    const entry = entries[txid];
    const finish = function(details) {
      next(null, {
        txid: txid,
        time: entry.time,
        size: entry.vsize != null ? entry.vsize : entry.size,
        fee: entry.fees != null ? entry.fees.base : entry.fee,
        total: details == null ? null : details.total,
        type: details == null ? null : details.type
      });
    };

    if (tx_cache.has(txid))
      return finish(tx_cache.get(txid));

    lib.get_rawtransaction(txid, function(tx) {
      if (!is_object(tx) || !Array.isArray(tx.vout))
        return finish(null);

      const details = {
        // add up in satoshis to avoid rounding errors
        total: tx.vout.reduce((sum, v) => sum + Math.round(v.value * 100000000), 0) / 100000000,
        type: tx_types[tx.type] || null
      };

      tx_cache.set(txid, details);
      finish(details);
    });
  }, function(err, txs) {
    cb(txs);
  });
}

function load(cb) {
  lib.get_raw_mempool(function(entries) {
    if (!is_object(entries))
      return cb(null);

    lib.get_blockcount(function(blockcount) {
      if (isNaN(parseInt(blockcount)))
        return cb(null);

      async.parallel({
        txs: next => get_txs(entries, txs => next(null, txs)),
        chain: next => get_blocks(parseInt(blockcount), (blocks, avg) => next(null, { blocks: blocks, avg: avg }))
      }, function(err, result) {
        const list = Object.values(entries);

        cb({
          updated: Math.floor(Date.now() / 1000),
          count: list.length,
          bytes: list.reduce((sum, e) => sum + (e.vsize != null ? e.vsize : e.size), 0),
          fees: Math.round(list.reduce((sum, e) => sum + (e.fees != null ? e.fees.base : e.fee) * 100000000, 0)) / 100000000,
          max_block_size: settings.mempool_page.max_block_size,
          avg_block_time: result.chain.avg,
          txs: result.txs,
          blocks: result.chain.blocks
        });
      });
    });
  });
}

module.exports = {
  // returns null if the wallet does not answer
  get_mempool: function(cb) {
    if (cached != null && Date.now() - cached_at < settings.mempool_page.cache_seconds * 1000)
      return cb(cached);

    waiting.push(cb);

    // only one lookup at a time, other visitors wait for the same answer
    if (waiting.length > 1)
      return;

    load(function(data) {
      const callbacks = waiting;

      waiting = [];
      cached = data;
      cached_at = Date.now();
      callbacks.forEach(callback => callback(data));
    });
  }
};

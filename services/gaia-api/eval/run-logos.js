#!/usr/bin/env node
'use strict';

/**
 * CLI entry for the Logos evaluation harness.
 *
 *   npm run eval:logos              against the deterministic stub
 *   npm run eval:logos -- --live    against the configured `reasoning` model
 *   npm run eval:logos:contabo      against production's model, inside the gaia-api container
 *
 * `--only=id,id` limits any of the three to those cases.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const args = process.argv.slice(2);
const onlyArg = args.find((a) => a.startsWith('--only='));
if (onlyArg && !/^--only=[\w,-]+$/.test(onlyArg)) {
  console.error('--only takes a comma-separated list of case ids');
  process.exit(2);
}

/**
 * Ships this eval/ directory into a throwaway directory in the running
 * container and runs it there with --live, next to the deployed src/ and its
 * provider config. No key leaves the server, and nothing is written to /app.
 */
function runOnContabo() {
  const host = process.env.GAIA_SSH_HOST || 'contabo';
  const tar = spawnSync('tar', ['-cf', '-', 'eval'], { cwd: path.resolve(__dirname, '..'), maxBuffer: 32 * 1024 * 1024 });
  if (tar.status !== 0) {
    console.error(`tar failed: ${tar.error ? tar.error.message : tar.stderr}`);
    return 1;
  }
  const inner = [
    'd=$(mktemp -d)',
    "trap 'rm -rf $d' EXIT",
    'tar -C $d -xf -',
    'ln -s /app/src $d/src',
    `cd /app && node $d/eval/run-logos.js --live ${onlyArg || ''}`,
  ].join(' && ');
  const run = spawnSync('ssh', ['-o', 'ServerAliveInterval=15', host, `docker exec -i gaia-api sh -c "${inner.replace(/\$/g, '\\$')}"`], {
    input: tar.stdout,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  return run.status === null ? 1 : run.status;
}

function createModel() {
  if (!args.includes('--live')) return require('../src/logos/logosModelStub').createLogosModelStub();
  const { createLogosModelClient, readLogosTimeoutMs } = require('../src/logos/logosModelClient');
  const { resolveRoleConfig } = require('../src/providerConfigResolver');
  const { createProviderStore } = require('../src/providerStore');
  const config = resolveRoleConfig('reasoning', createProviderStore(), process.env);
  if (!config) {
    console.error('No reasoning model configured here (provider role "reasoning" or REASONIQ_MODEL_*). For production\'s model: npm run eval:logos:contabo');
    process.exit(2);
  }
  return createLogosModelClient({ ...config, timeoutMs: readLogosTimeoutMs() });
}

async function main() {
  const model = createModel();
  const live = args.includes('--live');
  let { CASES: cases } = require('./logos-cases');
  if (onlyArg) {
    const ids = new Set(onlyArg.slice('--only='.length).split(','));
    cases = cases.filter((c) => ids.has(c.id));
    if (!cases.length) {
      console.error('no case matches --only');
      process.exit(2);
    }
  }
  const { runEvaluation } = require('./logos-harness');
  let done = 0;
  const onResult = live
    ? (r) => {
      done += 1;
      console.error(`[${done}/${cases.length}] ${r.case.id} ${r.allPassed ? 'ok' : 'FAIL'}`);
    }
    : undefined;
  const { report } = await runEvaluation(cases, model, onResult);

  console.log('Logos v0.1 — synthetic evaluation report');
  console.log(live
    ? `(design/evaluation cases, scored against ${model.config.model} via ${model.config.provider})\n`
    : '(design/evaluation cases, scored against the deterministic logosModelStub — NOT a real reasoning model)\n');
  console.log(`reasoner:                  ${report.reasonerVersion}`);
  console.log(`cases:                     ${report.total}`);
  console.log(`pass rate:                 ${report.passRate}`);
  console.log(`structured output valid:   ${report.structuredOutputValidRate}`);
  console.log(`citation integrity:        ${report.citationIntegrityRate}`);
  console.log(`degraded (fallback) rate:  ${report.degradedRate}`);
  console.log(`shallow rate:              ${report.shallowRate}`);
  console.log(`deep rate:                 ${report.deepRate}`);
  console.log(`hypothesis formation rate: ${report.hypothesisFormationRate}`);
  console.log(`sufficiency rate:          ${report.sufficiencyRate}`);
  console.log(`confidence:                min=${report.confidenceStats.min} max=${report.confidenceStats.max} avg=${report.confidenceStats.avg}`);

  if (report.stubSkippedVerdictCases) {
    console.log(`\nverdict checks skipped vs stub:  ${report.stubSkippedVerdictCases} (live-model criteria kept in expect)`);
  }
  const categoryEntries = Object.entries(report.categoryStats);
  if (categoryEntries.length > 1) {
    console.log('\nper category:');
    for (const [name, stats] of categoryEntries) {
      console.log(`  ${name.padEnd(30)} pass ${stats.passRate}  (${stats.total} case${stats.total === 1 ? '' : 's'})`);
    }
  }

  if (report.failures.length) {
    console.log(`\nfailures (${report.failures.length}):`);
    for (const f of report.failures) {
      console.log(`  [${f.id}] "${f.input}"`);
      for (const c of f.failedChecks) {
        console.log(`      ${c.name}: got ${JSON.stringify(c.got)}`);
      }
    }
  } else {
    console.log('\nno failures');
  }
}

if (args.includes('--contabo')) process.exit(runOnContabo());
else main();

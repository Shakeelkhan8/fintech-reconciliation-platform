// Noisy neighbour: does one tenant's burst of large uploads delay another tenant's small one?
// Tenant B uploads a 10-row file every few seconds and waits until it is parsed; tenant A
// (contention mode only) uploads a burst of large files at the start. Compare b_time_to_parsed
// between MODE=baseline and MODE=contention. Run with load/run-noisy-neighbour.sh.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://api:3000';
const MODE = __ENV.MODE || 'contention';
const A_FILES = Number(__ENV.A_FILES || 12);
const A_ROWS = Number(__ENV.A_ROWS || 10000);
const DURATION = __ENV.DURATION || '90s';
const RUN = __ENV.RUN_ID || String(Date.now());

const HEADER =
  'CPR No,Tracking No,Order Ref,COD Amount,Delivery Charges,GST,Net Payable,Delivered On,Remitted On';

const bTimeToParsed = new Trend('b_time_to_parsed', true);
const bTimedOut = new Counter('b_timed_out');
const aUploaded = new Counter('a_files_uploaded');

// Unique tracking numbers per file, so every upload is new work (a repeated file is a no-op).
function courierA(tag, rows) {
  const lines = ['Courier A statement (synthetic load test)', 'Merchant: Load', HEADER];
  for (let i = 0; i < rows; i++) {
    lines.push(`CPR-${tag},TRK-${tag}-${i},ORD-${tag}-${i},1000,100,16,884,01/11/2026,02/11/2026`);
  }
  return lines.join('\n') + '\n';
}

function upload(key, tag, rows) {
  return http.post(
    `${BASE}/v1/ingestions`,
    { source: 'courier_a', file: http.file(courierA(tag, rows), `${tag}.csv`, 'text/csv') },
    { headers: { Authorization: `Bearer ${key}` }, tags: { name: 'upload' } },
  );
}

const scenarios = {
  quiet: { executor: 'constant-vus', vus: 1, duration: DURATION, exec: 'quiet' },
};
if (MODE === 'contention') {
  scenarios.noisy = {
    executor: 'shared-iterations',
    vus: 4,
    iterations: A_FILES,
    maxDuration: DURATION,
    exec: 'noisy',
  };
}
export const options = { scenarios, summaryTrendStats: ['min', 'med', 'p(90)', 'p(95)', 'max', 'count'] };

export function noisy() {
  const res = upload(__ENV.KEY_A, `A-${RUN}-${__VU}-${__ITER}`, A_ROWS);
  if (check(res, { 'A upload accepted': (r) => r.status === 202 })) aUploaded.add(1);
}

export function quiet() {
  const started = Date.now();
  const res = upload(__ENV.KEY_B, `B-${RUN}-${__ITER}`, 10);
  if (!check(res, { 'B upload accepted': (r) => r.status === 202 })) return;
  const id = res.json('id');
  for (;;) {
    sleep(0.2);
    const status = http
      .get(`${BASE}/v1/ingestions/${id}`, {
        headers: { Authorization: `Bearer ${__ENV.KEY_B}` },
        tags: { name: 'status' },
      })
      .json('status');
    if (status === 'parsed' || status === 'failed') {
      bTimeToParsed.add(Date.now() - started);
      break;
    }
    if (Date.now() - started > 120000) {
      bTimedOut.add(1);
      break;
    }
  }
  sleep(3);
}

export function handleSummary(data) {
  const pick = (name) => data.metrics[name] && data.metrics[name].values;
  const out = {
    mode: MODE,
    a_files: MODE === 'contention' ? A_FILES : 0,
    a_rows_per_file: MODE === 'contention' ? A_ROWS : 0,
    b_time_to_parsed_ms: pick('b_time_to_parsed'),
    b_timed_out: (pick('b_timed_out') || { count: 0 }).count,
    a_files_uploaded: (pick('a_files_uploaded') || { count: 0 }).count,
  };
  return {
    stdout: JSON.stringify(out, null, 2) + '\n',
    [`/load/reports/noisy-neighbour-${MODE}.json`]: JSON.stringify(out, null, 2) + '\n',
  };
}

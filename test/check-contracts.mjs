import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join } from 'node:path';
import { loadSync } from '@grpc/proto-loader';

const baseline = 'e57771795447dd3322cfe69bc939b9dc035c2d5f';
const proto = 'src/proto/loyalty/v1/loyalty.proto';
const source = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const canonical = source(proto);
assert.equal(
  createHash('sha256').update(canonical).digest('hex'),
  'b023af3d99c275deabba2e21417790e34e8f039c973b2f819695317023a6df80',
  'Coordinate proto updates with CinemaPlatform',
);
if (!process.argv.includes('--standalone')) {
  const peer = process.env.MONOLITH_REPO ?? '../cinema-platform-back';
  assert.equal(
    source(join(peer, 'src/Cinema.Infrastructure/Protos/loyalty.proto')),
    canonical,
    'Platform proto differs from Loyalty',
  );
}

// Shared wire examples with GrpcGoldCheckoutTests, including the error branch.
const method = loadSync(proto)['loyalty.v1.LoyaltyService'].UseGoldUpgrade;
const request = Buffer.from('0a017512016f', 'hex');
const response = Buffer.from('12054552524f52', 'hex');
assert.deepEqual(method.requestDeserialize(request), {
  userId: 'u',
  orderId: 'o',
});
assert.deepEqual(
  method.requestSerialize({ userId: 'u', orderId: 'o' }),
  request,
);
assert.equal(method.responseDeserialize(response).errorMessage, 'ERROR');
assert.deepEqual(method.responseSerialize({ errorMessage: 'ERROR' }), response);

const examples = JSON.parse(readFileSync('test/idempotency.json', 'utf8'));
for (const { route, key, original, fields, status } of examples) {
  const checkout = route === '/api/orders' || route.endsWith('/checkout');
  const missing = !key || (checkout && !fields.quoteId);
  const conflict = original && !isDeepStrictEqual(original, fields);
  assert.equal(status, missing ? 400 : conflict ? 409 : 200, route);
}

const run = (...args) =>
  execFileSync(process.execPath, ['run', ...args], { stdio: 'inherit' });
run('buf:lint');
run('buf:build');
// Materialize the approved tree even when .git is a linked worktree file.
const dir = mkdtempSync(join(tmpdir(), 'cinema-proto-'));
try {
  const files = execFileSync(
    'git',
    ['ls-tree', '-r', '--name-only', baseline, '--', 'src/proto'],
    { encoding: 'utf8' },
  );
  for (const path of files.trim().split('\n')) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, execFileSync('git', ['show', baseline + ':' + path]));
  }
  run('buf:breaking', join(dir, 'src/proto'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}

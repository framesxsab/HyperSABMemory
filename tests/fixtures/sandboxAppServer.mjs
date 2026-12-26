import { createInterface } from 'node:readline';

const fault = process.argv[2];
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    if (fault === 'malformedRpc') {
      process.stdout.write('{not-valid-json\n');
      process.exit(0);
    }
    if (fault === 'slowExit') {
      send({ id, result: {userAgent:'codex_cli/0.179.0'} });
      continue;
    }
    send({ id, result: {userAgent:'codex_cli/0.179.0'} });
  }
  else if (method === 'initialized') continue;
  else if (method === 'windowsSandbox/readiness') {
    send({ id, result: { status: fault === 'missing' ? undefined
      : fault === 'notConfigured' || fault === 'updateRequired' ? fault : 'ready' } });
  } else if (method === 'thread/start') {
    send({ id, result: {
      cwd: fault === 'cwd' ? params.cwd + '-other' : params.cwd,
      model: fault === 'model' ? 'other' : params.model,
      thread: { id: 'local-probe', ephemeral: fault === 'persistent' ? false : true },
      sandbox: fault === 'missingSandbox' ? undefined : {
        writableRoots: fault==='extraRoot'?['extra']:[],
        type: fault==='unknown'?'other':fault === 'readOnly' ? 'readOnly' : fault === 'broad' ? 'dangerFullAccess' : 'workspaceWrite',
        networkAccess: fault === 'network' ? true : false
      },
      approvalPolicy: fault === 'approval' ? 'never' : params.approvalPolicy,
      approvalsReviewer: fault === 'reviewer' ? 'manual' : params.approvalsReviewer
    } });
    if (fault === 'hangOnClose') {
      await new Promise(() => {});
    }
  } else if (method === 'turn/start') {
    process.exitCode = 9;
    process.exit();
  } else process.exit(10);
}
if (fault === 'hangOnClose') {
  await new Promise(() => {});
}

import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Strong, Button, Lozenge, Stack, Inline } from '@forge/react';
import { invoke } from '@forge/bridge';

const DEC = { suggested: 'inprogress', confirmed: 'success', dismissed: 'removed' };
const ALERT = {
  open: ['removed', 'Possible conflict'],
  accepted: ['success', 'Confirmed conflict'],
  dismissed: ['default', 'Not a conflict'],
};
const RELATED = {
  open: ['default', 'Related decision'],
  accepted: ['success', 'Helpful reminder'],
  dismissed: ['default', 'Not relevant'],
};
const msg = (e) => String((e && e.message) || e);
const POLL_MS = 5000;
const POLL_MAX = 120; // 120 x 5s = 10 minutes, then stop

const App = () => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  const load = () =>
    Promise.all([invoke('getAlerts'), invoke('getDecisions'), invoke('getBackfill'), invoke('getChecking')])
      .then(([alerts, decisions, backfill, checking]) => {
        setError(null);
        setData({ alerts, decisions, backfill, checking });
      })
      .catch((e) => setError(msg(e)));

  useEffect(() => {
    load();
    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (n > POLL_MAX) {
        clearInterval(timer);
        return;
      }
      load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, []);

  const run = async (fn, args) => {
    try {
      await invoke(fn, args);
      await load();
    } catch (e) {
      setError(msg(e));
    }
  };

  if (error && !data) return <Text>Could not load: {error}</Text>;
  if (!data) return <Text>Loading...</Text>;
  const { alerts, decisions, backfill, checking } = data;

  const bfLine =
    backfill.state === 'idle'
      ? 'Not run yet.'
      : `${backfill.state}: ${backfill.issues || 0} issues, ${backfill.comments || 0} comments, ${backfill.pages || 0} pages, ${backfill.decisions || 0} decisions found${backfill.error ? ` (${backfill.error})` : ''}`;

  // Red conflicts first, quiet reminders after.
  const ordered = [...alerts.filter((a) => a.tier !== 'related'), ...alerts.filter((a) => a.tier === 'related')];

  return (
    <Stack space="space.200">
      {checking && <Text>Checking the latest comment against team decisions...</Text>}

      {ordered.map((a) => {
        const related = a.tier === 'related';
        const [appearance, label] = (related ? RELATED : ALERT)[a.status] || (related ? RELATED : ALERT).open;
        return (
          <Stack key={a.key} space="space.100">
            <Inline space="space.100">
              <Lozenge appearance={appearance} isBold={!related}>{label}</Lozenge>
              <Text>{Math.round((a.confidence || 0) * 100)}% {a.origin === 'rules' ? '(keyword rules)' : ''}</Text>
            </Inline>
            <Text>{a.reason}</Text>
            {a.workEvidence ? <Text>This text: "{a.workEvidence}"</Text> : null}
            <Text>
              Decision{a.decisionIssueKey ? ` (${a.decisionIssueKey})` : ''}: "{a.decisionEvidence || a.decisionText}"
            </Text>
            {a.status === 'open' && (
              <Inline space="space.100">
                <Button appearance={related ? 'default' : 'primary'} onClick={() => run('setAlertStatus', { key: a.key, status: 'accepted' })}>
                  {related ? 'Helpful' : 'Valid conflict'}
                </Button>
                <Button onClick={() => run('setAlertStatus', { key: a.key, status: 'dismissed' })}>
                  {related ? 'Not relevant' : 'Not a conflict'}
                </Button>
              </Inline>
            )}
          </Stack>
        );
      })}

      <Text><Strong>Decisions captured on this issue</Strong></Text>
      {!decisions.length && !alerts.length && !checking && <Text>Nothing to flag on this issue.</Text>}
      {!decisions.length && alerts.length > 0 && <Text>None yet.</Text>}
      {decisions.map((d) => (
        <Stack key={d.key} space="space.100">
          <Lozenge appearance={DEC[d.status] || 'default'}>{d.status}</Lozenge>
          <Text>{d.text}</Text>
          {d.status === 'suggested' && (
            <Inline space="space.100">
              <Button appearance="primary" onClick={() => run('setStatus', { key: d.key, status: 'confirmed' })}>Accept</Button>
              <Button onClick={() => run('setStatus', { key: d.key, status: 'dismissed' })}>Dismiss</Button>
            </Inline>
          )}
        </Stack>
      ))}

      <Text><Strong>Backfill</Strong></Text>
      <Text>{bfLine}</Text>
      <Inline space="space.100">
        <Button onClick={() => run('startBackfill')} isDisabled={backfill.state === 'running'}>Scan existing issues and pages</Button>
        <Button onClick={load}>Refresh status</Button>
      </Inline>
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
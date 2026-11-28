import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Strong, Button, Lozenge, Stack, Inline } from '@forge/react';
import { invoke } from '@forge/bridge';

const DEC = { suggested: 'inprogress', confirmed: 'success', dismissed: 'removed' };
const FILTERS = ['all', 'suggested', 'confirmed', 'dismissed'];
const ORIGIN = { ai: 'found by AI', rules: 'found by rules', sample: 'sample' };
const TRY = [
  "Let's send user phone numbers to a US analytics SDK for event tracking.",
  "Let's add SMS one-time-code login so signup is faster.",
  "Let's store the account balance in local storage so the app opens faster.",
];
const msg = (e) => String((e && e.message) || e);

const App = () => {
  const [items, setItems] = useState(null);
  const [ai, setAi] = useState(null);
  const [filter, setFilter] = useState('all');
  const [note, setNote] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const [error, setError] = useState(null);

  const load = () =>
    Promise.all([invoke('getRegister'), invoke('getAiStatus')])
      .then(([reg, status]) => {
        setItems(reg);
        setAi(status);
      })
      .catch((e) => setError(msg(e)));

  useEffect(() => {
    load();
  }, []);

  const mark = async (key, status) => {
    try {
      await invoke('setStatus', { key, status });
      await load();
    } catch (e) {
      setError(msg(e));
    }
  };

  const sample = async (fn) => {
    try {
      const r = await invoke(fn);
      setNote(fn === 'loadSample' ? `Added ${r.added} sample decisions.` : `Removed ${r.removed} sample decisions.`);
      await load();
    } catch (e) {
      setError(msg(e));
    }
  };

  const clearAll = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    try {
      const r = await invoke('clearAll');
      setNote(`Deleted ${r.removed} decisions and their alerts.`);
      setConfirmClear(false);
      await load();
    } catch (e) {
      setError(msg(e));
    }
  };

  if (error) return <Text>Could not load: {error}</Text>;
  if (!items) return <Text>Loading...</Text>;

  const count = (f) => (f === 'all' ? items.length : items.filter((d) => d.status === f).length);
  const shown = filter === 'all' ? items : items.filter((d) => d.status === filter);
  const hasSample = items.some((d) => d.origin === 'sample');

  return (
    <Stack space="space.200">
      <Text><Strong>Decision register</Strong> - {items.length} captured. Nothing is trusted until a person confirms it.</Text>
      {ai && <Text>{ai.text}</Text>}

      {!items.length && (
        <Text>Nothing captured yet. Click "Load sample workspace" to try the app, or open any issue and use "Scan existing issues and pages".</Text>
      )}

      <Inline space="space.100">
        <Button onClick={() => sample('loadSample')}>Load sample workspace</Button>
        {hasSample && <Button onClick={() => sample('clearSample')}>Remove sample decisions</Button>}
        <Button appearance={confirmClear ? 'danger' : 'default'} onClick={clearAll}>
          {confirmClear ? 'Click again to delete everything' : 'Clear all decisions (test reset)'}
        </Button>
        {confirmClear && <Button onClick={() => setConfirmClear(false)}>Cancel</Button>}
      </Inline>
      {note ? <Text>{note}</Text> : null}
      {hasSample && (
        <Stack space="space.050">
          <Text><Strong>Try it:</Strong> open any Jira issue, add one of these comments, and watch the decision-guard panel (about 15 seconds).</Text>
          {TRY.map((t) => <Text key={t}>- {t}</Text>)}
        </Stack>
      )}

      <Inline space="space.100">
        {FILTERS.map((f) => (
          <Button key={f} appearance={filter === f ? 'primary' : 'default'} onClick={() => setFilter(f)}>
            {f} ({count(f)})
          </Button>
        ))}
        <Button onClick={load}>Refresh</Button>
      </Inline>

      {!shown.length && <Text>Nothing in this list.</Text>}
      {shown.map((d) => (
        <Stack key={d.key} space="space.100">
          <Inline space="space.100">
            <Lozenge appearance={DEC[d.status] || 'default'}>{d.status}</Lozenge>
            <Lozenge>{ORIGIN[d.origin] || d.origin}</Lozenge>
            <Text>{d.where}</Text>
          </Inline>
          <Text>{d.text}</Text>
          <Inline space="space.100">
            {d.status !== 'confirmed' && <Button appearance="primary" onClick={() => mark(d.key, 'confirmed')}>Accept</Button>}
            {d.status !== 'dismissed' && <Button onClick={() => mark(d.key, 'dismissed')}>Dismiss</Button>}
          </Inline>
        </Stack>
      ))}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

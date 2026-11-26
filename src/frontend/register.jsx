import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Text, Strong, Button, Lozenge, Stack, Inline } from '@forge/react';
import { invoke } from '@forge/bridge';

const DEC = { suggested: 'inprogress', confirmed: 'success', dismissed: 'removed' };
const FILTERS = ['all', 'suggested', 'confirmed', 'dismissed'];
const msg = (e) => String((e && e.message) || e);

const App = () => {
  const [items, setItems] = useState(null);
  const [filter, setFilter] = useState('suggested');
  const [error, setError] = useState(null);

  const load = () =>
    invoke('getRegister')
      .then(setItems)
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

  if (error) return <Text>Could not load: {error}</Text>;
  if (!items) return <Text>Loading...</Text>;

  const count = (f) => (f === 'all' ? items.length : items.filter((d) => d.status === f).length);
  const shown = filter === 'all' ? items : items.filter((d) => d.status === filter);

  return (
    <Stack space="space.200">
      <Text><Strong>Decision register</Strong> - {items.length} captured. Nothing is trusted until a person confirms it.</Text>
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
            <Lozenge>{d.origin === 'ai' ? 'found by AI' : 'found by rules'}</Lozenge>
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
import { useEffect, useState } from 'react';
import { Button, Card, PageHeader } from '@/components/ui/index.tsx';
import { readDevice } from '@/lib/device.ts';

import { useOnline } from '@/lib/hooks.ts';

export default function Device() {
  const online = useOnline();
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof readDevice>>>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    readDevice().then((info) => {
      if (active) {
        setSnapshot(info);
        setError(false);
      }
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [online, revision]);

  const fields = snapshot ? [
    ['Plataforma', snapshot.environment],
    ['Conectividade', snapshot.connection],
    ['Bateria', snapshot.battery],
    ['Armazenamento do app', snapshot.storage],
    ['Fuso do dispositivo', snapshot.timezone],
  ] : [];

  return (
    <div>
      <PageHeader title="Dispositivo" subtitle="Diagnóstico local com os dados disponibilizados pelo sistema." />
      <Card className="p-5">
        {error && <p role="alert">Não foi possível consultar o dispositivo.</p>}
        {!snapshot && !error && <p role="status">Consultando dispositivo…</p>}
        <dl className="divide-y divide-line">
          {fields.map(([label, value]) => (
            <div key={label} className="flex flex-wrap justify-between gap-2 py-3">
              <dt className="text-muted">{label}</dt><dd>{value}</dd>
            </div>
          ))}
        </dl>
        <Button className="mt-4" variant="outline" onClick={() => setRevision((value) => value + 1)}>Atualizar diagnóstico</Button>
      </Card>
    </div>
  );
}

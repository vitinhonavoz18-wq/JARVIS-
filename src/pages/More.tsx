import { Link } from 'react-router-dom';
import { NAV_GROUPS } from '@/components/layout/AppShell.tsx';
import { PageHeader } from '@/components/ui/index.tsx';

/** "Mais": todos os módulos do JARVIS organizados por área. */
export default function More() {
  return (
    <div className="space-y-6">
      <PageHeader title="Mais" subtitle="Todos os módulos do JARVIS." />
      {NAV_GROUPS.map((g) => (
        <section key={g.title}>
          <h2 className="label-tech mb-2">{g.title}</h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {g.items.map((n) => (
              <Link key={n.to} to={n.to} className="glass glow-border flex flex-col gap-3 rounded-2xl p-4 transition hover:-translate-y-0.5">
                <n.icon className="h-5 w-5 text-cyan" />
                <span className="text-sm font-medium">{n.label}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

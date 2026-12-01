import { lazy, Suspense } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { AppProvider, useApp } from '@/lib/app.tsx';
import { JarvisProvider } from '@/lib/jarvis.tsx';
import { AppShell } from '@/components/layout/AppShell.tsx';
import { Button, Spinner } from '@/components/ui/index.tsx';
import Dashboard from '@/pages/Dashboard.tsx';

const Chat = lazy(() => import('@/pages/Chat.tsx'));
const Agenda = lazy(() => import('@/pages/Agenda.tsx'));
const Tasks = lazy(() => import('@/pages/Tasks.tsx'));
const Notes = lazy(() => import('@/pages/Notes.tsx'));
const Projects = lazy(() => import('@/pages/Projects.tsx'));
const Routines = lazy(() => import('@/pages/Routines.tsx'));
const Focus = lazy(() => import('@/pages/Focus.tsx'));
const Knowledge = lazy(() => import('@/pages/Knowledge.tsx'));
const Reports = lazy(() => import('@/pages/Reports.tsx'));
const Settings = lazy(() => import('@/pages/Settings.tsx'));
const Login = lazy(() => import('@/pages/Login.tsx'));
const Executive = lazy(() => import('@/pages/Executive.tsx'));
const AutomationStudio = lazy(() => import('@/pages/AutomationStudio.tsx'));
const AiEngine = lazy(() => import('@/pages/AiEngine.tsx'));
const MyLife = lazy(() => import('@/pages/MyLife.tsx'));
const Brain = lazy(() => import('@/pages/Brain.tsx'));
const Companies = lazy(() => import('@/pages/Companies.tsx'));
const Decisions = lazy(() => import('@/pages/Decisions.tsx'));
const NeuralMap = lazy(() => import('@/pages/NeuralMap.tsx'));
const Vault = lazy(() => import('@/pages/Vault.tsx'));
const More = lazy(() => import('@/pages/More.tsx'));

function Loading() {
  return <div className="grid h-full place-items-center"><Spinner className="h-7 w-7" /></div>;
}

function Gate() {
  const { status, retryPreferences, signOut, mode } = useApp();
  if (status === 'error') return (
    <main className="grid min-h-dvh place-items-center p-6">
      <section className="glass-overlay max-w-md rounded-2xl border border-line p-6" role="alert">
        <h1 className="font-display text-xl">Não foi possível abrir seu perfil</h1>
        <p className="my-4 text-muted">Tente carregar suas preferências novamente.</p>
        <div className="flex gap-3">
          <Button onClick={retryPreferences}>Tentar novamente</Button>
          {mode === 'cloud' && <Button variant="ghost" onClick={signOut}>Sair</Button>}
        </div>
      </section>
    </main>
  );
  if (status === 'loading') return <Loading />;
  if (status === 'signed_out') return <Suspense fallback={<Loading />}><Login /></Suspense>;
  return (
    <JarvisProvider>
      <Suspense fallback={<Loading />}>
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<Dashboard />} />
            <Route path="conversar" element={<Chat />} />
            <Route path="agenda" element={<Agenda />} />
            <Route path="tarefas" element={<Tasks />} />
            <Route path="notas" element={<Notes />} />
            <Route path="projetos" element={<Projects />} />
            <Route path="rotinas" element={<Routines />} />
            <Route path="foco" element={<Focus />} />
            <Route path="conhecimento" element={<Knowledge />} />
            <Route path="relatorios" element={<Reports />} />
            <Route path="configuracoes" element={<Settings />} />
            <Route path="executivo" element={<Executive />} />
            <Route path="automacoes" element={<AutomationStudio />} />
            <Route path="ai-engine" element={<AiEngine />} />
            <Route path="vida" element={<MyLife />} />
            <Route path="cerebro" element={<Brain />} />
            <Route path="cerebro/empresas" element={<Companies />} />
            <Route path="cerebro/empresas/:id" element={<Companies />} />
            <Route path="cerebro/decisoes" element={<Decisions />} />
            <Route path="cerebro/mapa" element={<NeuralMap />} />
            <Route path="cerebro/memorias" element={<Knowledge />} />
            <Route path="cerebro/cofre" element={<Vault />} />
            <Route path="mais" element={<More />} />
            <Route path="*" element={<Dashboard />} />
          </Route>
        </Routes>
      </Suspense>
    </JarvisProvider>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppProvider>
        <Gate />
      </AppProvider>
    </BrowserRouter>
  );
}

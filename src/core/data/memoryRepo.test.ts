import { expect, it, vi } from 'vitest';
import { MemoryRepo } from './memoryRepo.ts';

it('não publica alterações que falharam ao gravar no aparelho', async () => {
  const save = vi.fn();
  const repo = new MemoryRepo('local', { load: () => null, save });
  const tasks = repo.table('tasks');
  const original = await tasks.insert({ title: 'Estudar' });
  const changed = vi.fn();
  repo.onChange(changed);
  save.mockImplementation(() => { throw new Error('Sem espaço'); });

  await expect(tasks.insert({ title: 'Treinar' })).rejects.toThrow('Sem espaço');
  await expect(tasks.update(original.id, { title: 'Ler' })).rejects.toThrow('Sem espaço');
  await expect(tasks.remove(original.id)).rejects.toThrow('Sem espaço');
  expect(await tasks.list()).toEqual([original]);
  expect(changed).not.toHaveBeenCalled();
});

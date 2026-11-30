import { db } from './db.ts';

export async function seedActivityTypesIfEmpty(): Promise<void> {
  const existingTypes = await db
    .prepare(`SELECT COUNT(*) as cnt FROM activity_types`)
    .get<{ cnt: number }>();
  if (!existingTypes || existingTypes.cnt === 0) {
    const ins = db.prepare(`
      INSERT OR IGNORE INTO activity_types (name, category, description, default_shift, active)
      VALUES (?, ?, ?, ?, 1)
    `);
    await ins.run('Reforço Escolar', 'Educacional', 'Aulas de alfabetização, matemática e acompanhamento pedagógico.', 'Manhã');
    await ins.run('Acompanhamento Psicológico', 'Saúde e Psicologia', 'Atendimento psicológico infantil, ludoterapia e orientação familiar.', 'Integral');
    await ins.run('Atendimento Médico / Pediatria', 'Saúde e Psicologia', 'Triagem pediátrica, clínica geral e encaminhamentos de saúde.', 'Manhã');
    await ins.run('Projeto Esportivo', 'Esporte e Cidadania', 'Oficinas de futebol social, capoeira, atletismo e convivência.', 'Tarde');
    await ins.run('Oficina de Artes e Leitura Viva', 'Cultura e Leitura', 'Mediação de leitura, artes visuais e expressão cultural.', 'Tarde');
    await ins.run('Assistência e Orientação Familiar', 'Assistência Social', 'Atendimento socioassistencial, benefícios e apoio às famílias.', 'Integral');
  }

  const reforco = await db
    .prepare(`SELECT id FROM activity_types WHERE name = 'Reforço Escolar'`)
    .get<{ id: number }>();
  const esporte = await db
    .prepare(`SELECT id FROM activity_types WHERE name = 'Projeto Esportivo'`)
    .get<{ id: number }>();
  if (reforco) {
    await db
      .prepare(`UPDATE attendance_classes SET activity_type_id = ? WHERE activity_type_id IS NULL AND lower(name) LIKE '%refor%'`)
      .run(reforco.id);
  }
  if (esporte) {
    await db
      .prepare(`UPDATE attendance_classes SET activity_type_id = ? WHERE activity_type_id IS NULL AND (lower(name) LIKE '%futebol%' OR lower(name) LIKE '%esport%')`)
      .run(esporte.id);
  }
}

export async function seedDatabaseIfEmpty(): Promise<void> {
  await seedActivityTypesIfEmpty();
}

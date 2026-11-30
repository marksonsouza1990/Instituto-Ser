import { db } from './db.ts';

export function seedActivityTypesIfEmpty(): void {
  const existingTypes = db.prepare(`SELECT COUNT(*) as cnt FROM activity_types`).get() as {
    cnt: number;
  };
  if (existingTypes.cnt === 0) {
    const ins = db.prepare(`
      INSERT OR IGNORE INTO activity_types (name, category, description, default_shift, active)
      VALUES (?, ?, ?, ?, 1)
    `);
    ins.run('Reforço Escolar', 'Educacional', 'Aulas de alfabetização, matemática e acompanhamento pedagógico.', 'Manhã');
    ins.run('Acompanhamento Psicológico', 'Saúde e Psicologia', 'Atendimento psicológico infantil, ludoterapia e orientação familiar.', 'Integral');
    ins.run('Atendimento Médico / Pediatria', 'Saúde e Psicologia', 'Triagem pediátrica, clínica geral e encaminhamentos de saúde.', 'Manhã');
    ins.run('Projeto Esportivo', 'Esporte e Cidadania', 'Oficinas de futebol social, capoeira, atletismo e convivência.', 'Tarde');
    ins.run('Oficina de Artes e Leitura Viva', 'Cultura e Leitura', 'Mediação de leitura, artes visuais e expressão cultural.', 'Tarde');
    ins.run('Assistência e Orientação Familiar', 'Assistência Social', 'Atendimento socioassistencial, benefícios e apoio às famílias.', 'Integral');
  }

  // Ensure existing attendance_classes without activity_type_id get linked cleanly
  const reforco = db.prepare(`SELECT id FROM activity_types WHERE name = 'Reforço Escolar'`).get() as { id: number } | undefined;
  const esporte = db.prepare(`SELECT id FROM activity_types WHERE name = 'Projeto Esportivo'`).get() as { id: number } | undefined;
  if (reforco) {
    db.prepare(`UPDATE attendance_classes SET activity_type_id = ? WHERE activity_type_id IS NULL AND lower(name) LIKE '%refor%'`).run(reforco.id);
  }
  if (esporte) {
    db.prepare(`UPDATE attendance_classes SET activity_type_id = ? WHERE activity_type_id IS NULL AND (lower(name) LIKE '%futebol%' OR lower(name) LIKE '%esport%')`).run(esporte.id);
  }
}

export function seedDatabaseIfEmpty(): void {
  seedActivityTypesIfEmpty();
}

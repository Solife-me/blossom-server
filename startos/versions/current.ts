import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:6',
  releaseNotes: {
    en_US: 'Renew protection for attachments up to 90 days before it expires.',
    es_ES:
      'Renueva la protección de los archivos adjuntos hasta 90 días antes de que caduque.',
    de_DE:
      'Verlängere den Schutz für Anhänge bis zu 90 Tage vor seinem Ablauf.',
    pl_PL: 'Odnów ochronę załączników do 90 dni przed jej wygaśnięciem.',
    fr_FR:
      'Renouvelez la protection des pièces jointes jusqu’à 90 jours avant son expiration.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})

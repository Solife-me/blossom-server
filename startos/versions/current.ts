import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:5',
  releaseNotes: {
    en_US:
      'Configure multiple paid storage tiers with monthly or yearly USD prices. View active subscribers and their npubs in Blossom Admin. Adjust the protected and total storage allowances per user in StartOS Actions.',
    es_ES:
      'Configura varios planes de almacenamiento de pago con precios mensuales o anuales en USD. Consulta los suscriptores activos y sus npubs en Blossom Admin. Ajusta las cuotas de almacenamiento protegido y total por usuario en las acciones de StartOS.',
    de_DE:
      'Richte mehrere kostenpflichtige Speicherpläne mit Monats- oder Jahrespreisen in USD ein. Aktive Abonnenten und ihre npubs sind in Blossom Admin sichtbar. Passe die Limits für geschützten und gesamten Speicher pro Benutzer in den StartOS-Aktionen an.',
    pl_PL:
      'Skonfiguruj kilka płatnych planów pamięci z cenami miesięcznymi lub rocznymi w USD. Zobacz aktywnych subskrybentów i ich klucze npub w Blossom Admin. Ustaw limity pamięci chronionej i całkowitej dla użytkowników w akcjach StartOS.',
    fr_FR:
      'Configurez plusieurs offres de stockage payantes avec des tarifs mensuels ou annuels en USD. Consultez les abonnés actifs et leurs npubs dans Blossom Admin. Ajustez les quotas de stockage protégé et total par utilisateur dans les actions StartOS.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})

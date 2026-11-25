import { IMPOSSIBLE, VersionInfo } from '@start9labs/start-sdk'

export const current = VersionInfo.of({
  version: '6.5.0:7',
  releaseNotes: {
    en_US:
      'Buy several months or years of paid storage in one payment and carry unused time into renewals. Update your storage client to create new invoices.',
    es_ES:
      'Compra varios meses o años de almacenamiento de pago en un solo pago y conserva el tiempo restante al renovar. Actualiza tu cliente de almacenamiento para crear nuevas facturas.',
    de_DE:
      'Kaufe mehrere Monate oder Jahre Speicherplatz mit einer Zahlung und nimm die Restlaufzeit bei der Verlängerung mit. Aktualisiere deinen Speicherclient, um neue Rechnungen zu erstellen.',
    pl_PL:
      'Kup kilka miesięcy lub lat płatnego miejsca w jednej płatności i zachowaj pozostały czas przy przedłużaniu. Zaktualizuj klienta, aby tworzyć nowe faktury.',
    fr_FR:
      'Achetez plusieurs mois ou années de stockage en un seul paiement et conservez le temps restant lors du renouvellement. Mettez à jour votre client de stockage pour créer de nouvelles factures.',
  },
  migrations: {
    up: async () => {},
    down: IMPOSSIBLE,
  },
})

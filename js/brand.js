// Branding values with safe defaults. The real values live in js/config.js (BRAND).
import * as cfg from './config.js';

export const BRAND = Object.freeze({
  orgName: 'Cabalinadan High School',
  appName: 'CoMSCA',
  assocName: 'Community-Managed Savings and Credit Association',
  defaultAssociationName: 'Cabalinadan High School CoMSCA',
  siteUrl: '',
  ...(cfg.BRAND || {}),
});

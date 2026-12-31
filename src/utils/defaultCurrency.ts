/**
 * The site-wide default currency (#1711). The check is the ISO 4217 shape only:
 * three uppercase letters. No list of active currency codes is shipped.
 */

/** The part of ConfigurationManager this reads. */
export interface CurrencyConfig {
  getProperty(key: string): unknown;
}

/**
 * Return the site's default currency.
 * @param config - The configuration to read
 * @returns The configured ISO 4217 currency code
 * @throws When the configured value is not three uppercase letters
 */
export function getDefaultCurrency(config: CurrencyConfig): string {
  const value = config.getProperty('ngdpbase.default.currency');
  if (typeof value === 'string' && /^[A-Z]{3}$/.test(value)) {
    return value;
  }
  throw new Error('Configuration error: ngdpbase.default.currency must be three uppercase letters, such as USD or EUR. ' + 'Change it in Admin > Configuration (/admin/configuration#config-ngdpbase.default.currency).');
}

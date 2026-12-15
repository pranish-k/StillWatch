/** A settings file Stillwatch refuses to edit, because it cannot be read as settings. */
export class SettingsParseError extends Error {
  override name = 'SettingsParseError';
}

/**
 * Align a raw Celsius value (from the Kumo backend) to the Celsius equivalent
 * of the integer °F that the Kumo app would display.
 *
 * Without this, HomeKit and the Kumo app can show different °F values for
 * the same backend Celsius reading (e.g. 22.5 °C → Kumo shows 73 °F,
 * HomeKit may show 72 °F).
 */
export function alignCelsiusToFahrenheit(celsius: number): number {
  const fahrenheit = Math.round(celsius * 9 / 5 + 32);
  return (fahrenheit - 32) * 5 / 9;
}

/**
 * Round a Celsius value (received from HomeKit) to the nearest 0.5 °C
 * that corresponds to the user's intended integer °F.
 *
 * Replaces the plain roundHalf() function when fahrenheitCompat is enabled.
 */
export function roundToFahrenheitAlignedCelsius(celsius: number): number {
  const fahrenheit = Math.round(celsius * 9 / 5 + 32);
  return Math.round((fahrenheit - 32) * 5 / 9 * 2) / 2;
}

# Plan: Fix Kumo / HomeKit Fahrenheit Temperature Mismatch

## Background

Issue #3 in the README describes a known discrepancy between what the Kumo app and the HomeKit Home app display for the same thermostat setpoint. The root cause is that both applications independently convert the same Celsius value stored in the backend to Fahrenheit, but they apply different rounding strategies, so displayed temperatures can differ by 1°F at certain values.

---

## Root Cause Analysis

### How the backend works

The Kumo cloud and direct-IP API store all temperature values in **Celsius** (e.g. `spCool`, `spHeat`, `roomTemp`). The device hardware accepts setpoints in 0.5 °C increments.

### How the Kumo app converts

The Kumo app converts a Celsius value to Fahrenheit by rounding to the nearest integer:

```
kumoFahrenheit = Math.round(celsius × 9/5 + 32)
```

### How HomeKit / iOS converts

HomeKit's `Characteristic.Temperature` values are always Celsius. iOS then converts for display using its own internal rounding — which can produce 0.5 °F increments instead of integer °F, or use a different tie-breaking rule.

### Where the gap appears

Because 0.5 °C increments do not map evenly to integer Fahrenheit degrees, collisions and gaps exist. Example:

| Backend (°C) | True °F  | Kumo app shows | HomeKit may show |
|-------------|---------|---------------|-----------------|
| 22.0        | 71.6 °F | 72 °F         | 71.5 °F or 72 °F |
| 22.5        | 72.5 °F | **73 °F**     | **72.5 °F or 72 °F** ← mismatch |
| 23.0        | 73.4 °F | 73 °F         | 73 °F            |
| 23.5        | 74.3 °F | 74 °F         | 74 °F            |

22.5 °C is the canonical problem value: Kumo rounds 72.5 up to 73, while iOS may display it as 72.5 or 72.

The same collision affects every value where `celsius × 9/5 + 32` lands exactly on `.5`.

---

## Proposed Fix

### Approach: Fahrenheit alignment on the read path

When the plugin reads a temperature from the device and passes it to HomeKit, align the Celsius value so that HomeKit will display the same integer °F as the Kumo app:

```
alignedCelsius = (Math.round(rawCelsius × 9/5 + 32) − 32) × 5/9
```

This converts the raw Celsius value → nearest integer °F (Kumo's rounding) → back to the Celsius equivalent that iOS will display as that same integer °F with no ambiguity.

**Example:**
`22.5 °C` → `Math.round(72.5)` = `73 °F` → `(73 − 32) × 5/9` = `22.78 °C`
HomeKit displays `22.78 °C` as `73.0 °F` ✓ (matches Kumo app)

### Approach: Fahrenheit-aware rounding on the write path

When a user sets a temperature in HomeKit (in °F), iOS converts to Celsius with ~0.1 °C resolution before sending it to the plugin. The current `roundHalf` function rounds to the nearest 0.5 °C, which mostly works but can diverge from what Kumo would have chosen.

Replace `roundHalf` (for Fahrenheit users) with:

```
fahrenheitRound(celsius):
  f = Math.round(celsius × 9/5 + 32)   // target integer °F
  return Math.round((f − 32) × 5/9 × 2) / 2   // back to nearest 0.5 °C
```

This guarantees the stored Celsius value is the closest 0.5 °C to the intended integer °F, so the Kumo app will display the same °F the user set.

### Opt-in config flag

Users in Celsius regions do not want their values silently adjusted. The fix should be gated behind a new boolean config option:

```
fahrenheitCompat: true
```

Default is `false` (no behavioural change for existing users).

---

## Files to Change

### 1. `config.schema.json`

Add the new option to the schema `properties` object:

```json
"fahrenheitCompat": {
    "title": "Fahrenheit compatibility mode",
    "description": "Align temperature values so Kumo app and Home app show the same °F. Enable only when your HomeKit region is set to Fahrenheit.",
    "type": "boolean",
    "required": false
}
```

### 2. `src/settings.ts`

No changes required; `fahrenheitCompat` is read directly from `platform.config`.

### 3. Create `src/tempConversion.ts` (new shared utility file)

Centralise the conversion logic so all three accessory files share one implementation:

```typescript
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
```

### 4. `src/platformAccessory.ts`

**Read path** — `updateCurrentTemperature()` (around line 340):

```typescript
// Before (existing):
currentValue = this.accessory.context.device.roomTemp;

// After:
const raw = this.accessory.context.device.roomTemp;
currentValue = this.platform.config.fahrenheitCompat
  ? alignCelsiusToFahrenheit(raw)
  : raw;
```

Apply the same pattern for `room_temp_a`.

**Write path** — `handleTargetTemperatureSet()` (around line 529):

```typescript
// Before (existing):
value = this.roundHalf(value);

// After:
value = this.platform.config.fahrenheitCompat
  ? roundToFahrenheitAlignedCelsius(value)
  : this.roundHalf(value);
```

### 5. `src/ductless.ts`

**Read path** — `updateCurrentTemperature()` (around line 469), `updateTargetHeaterCoolingThresholdTemperature()` (around line 447), `updateTargetHeaterHeatingThresholdTemperature()` (around line 458):

Apply `alignCelsiusToFahrenheit` conditionally (same pattern as above) when reading `roomTemp`, `room_temp`, `spCool`, `sp_cool`, `spHeat`, `sp_heat`.

**Write path** — `handleTargetHeaterCoolingThresholdTemperatureSet()` (around line 651) and `handleTargetHeaterHeatingThresholdTemperatureSet()` (around line 675):

Replace `this.roundHalf(value)` with `roundToFahrenheitAlignedCelsius(value)` when config flag is set.

### 6. `src/ductless_simple.ts`

Same changes as `ductless.ts` — mirror the read and write path adjustments in the equivalent methods.

### 7. `README.md`

Replace the current Issue #3 entry:

```
3. Issue #3. The temperature calculations used by Kumo and Homekit are not identical.
As the temperature used on the backend is entirely in celcius both the Kumo app and
Home apps convert these values to farenheit. There are some discrpencies in the
calculation which will lead to temeperatures being incorrectly reported at certain values.
```

With a documented fix:

```
3. Issue #3. Fahrenheit display mismatch between Kumo app and HomeKit. The Kumo backend
stores temperatures in Celsius; both apps independently convert to °F with slightly
different rounding, so at certain values (e.g. 22.5 °C) the Kumo app shows 73 °F while
HomeKit shows 72 °F. To fix this, enable the "Fahrenheit compatibility mode" option in
the plugin settings (`fahrenheitCompat: true`). This aligns all temperatures to the
nearest integer °F before passing them to HomeKit, ensuring both apps agree. Leave this
option disabled if your HomeKit region is set to Celsius.
```

---

## Testing Checklist

- [ ] With `fahrenheitCompat: false` (default), verify no change in behaviour for Celsius users.
- [ ] With `fahrenheitCompat: true`, verify the following known problem values:
  - Device reports 22.5 °C → HomeKit displays 73 °F (same as Kumo app).
  - Device reports 22.0 °C → HomeKit displays 72 °F (same as Kumo app).
  - Device reports 23.0 °C → HomeKit displays 73 °F (same as Kumo app).
- [ ] Set 73 °F in HomeKit with `fahrenheitCompat: true` → Kumo app shows 73 °F.
- [ ] Set 72 °F in HomeKit with `fahrenheitCompat: true` → Kumo app shows 72 °F.
- [ ] Min/max setpoint enforcement (`minCoolSetpoint`, `maxHeatSetpoint`) still applied after alignment.
- [ ] Both cloud and direct-IP access paths behave correctly.
- [ ] Plugin builds with no TypeScript errors (`npm run build`).

---

## Implementation Order

1. Create `src/tempConversion.ts` with shared utility functions.
2. Update `config.schema.json`.
3. Update `src/platformAccessory.ts` (read + write paths).
4. Update `src/ductless.ts` (read + write paths).
5. Update `src/ductless_simple.ts` (read + write paths).
6. Update `README.md`.
7. Run `npm run build` and verify no TypeScript errors.
8. Manual integration test against a real device (or review trace logs with test values).

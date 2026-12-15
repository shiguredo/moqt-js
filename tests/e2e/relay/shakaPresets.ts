import type { Page } from "@playwright/test";

/** Publisher の Shaka Player preset の種類 */
export type ShakaPlayerPreset = "locmaf" | "locmaf-av1" | "locmaf-h265" | "loc";

/**
 * Publisher の Shaka Player preset を押し、Shaka 向けの設定が適用されたことを確かめる
 *
 * packaging と映像 codec は preset ごとに異なる。音声 codec は Opus、音声の配送は
 * Subgroup に統一される。
 */
export async function applyShakaPlayerPreset(page: Page, preset: ShakaPlayerPreset): Promise<void> {
  await page.getByTestId(`shaka-player-${preset}-preset`).click();
  const expectedPackaging = preset === "loc" ? "loc" : "locmaf";
  const expectedVideoCodecs: Record<ShakaPlayerPreset, string> = {
    locmaf: "vp9",
    "locmaf-av1": "av1",
    "locmaf-h265": "h265",
    loc: "av1",
  };
  const expectedVideoCodec = expectedVideoCodecs[preset];
  await page.waitForFunction(
    ({ packaging, videoCodec }) => {
      const packagingSelect = document.querySelector('[data-testid="packaging"]');
      const videoCodecSelect = document.querySelector('[data-testid="video-codec"]');
      const audioCodecSelect = document.querySelector('[data-testid="audio-codec"]');
      const audioDeliverySelect = document.querySelector('[data-testid="audio-delivery"]');
      return (
        packagingSelect instanceof HTMLSelectElement &&
        packagingSelect.value === packaging &&
        videoCodecSelect instanceof HTMLSelectElement &&
        videoCodecSelect.value === videoCodec &&
        audioCodecSelect instanceof HTMLSelectElement &&
        audioCodecSelect.value === "opus" &&
        audioDeliverySelect instanceof HTMLSelectElement &&
        audioDeliverySelect.value === "subgroup"
      );
    },
    { packaging: expectedPackaging, videoCodec: expectedVideoCodec },
  );
}

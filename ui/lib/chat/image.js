// @ts-check
// Images in a message (spec G8): a part `{ type: "image", data_url }`. The engine accepts png, jpeg, gif and webp, at most 5,000,000
// characters of data URL each and 4 to a message; base64 makes a file a third bigger, so the file limit is below 5 MB.

export const IMAGES_MAX = 4;
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** The largest file whose data URL fits the engine's 5,000,000 characters (4 characters per 3 bytes, plus the prefix). */
export const IMAGE_MAX_BYTES = 3_700_000;

/** Only these sources are ever drawn: a part from the store could say anything. @param {unknown} url */
export const safeImage = (url) => typeof url === "string" && /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]*$/.test(url);

/** A picked or pasted file as an image part, or the reason it is refused. @param {File} file @returns {Promise<{ type: "image", data_url: string } | string>} */
export async function readImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) return `${file.name || "file"}: only png, jpeg, gif and webp images`;
  if (file.size > IMAGE_MAX_BYTES) return `${file.name || "image"}: over ${IMAGE_MAX_BYTES / 1_000_000} MB`;
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { type: "image", data_url: `data:${file.type};base64,${btoa(bin)}` };
}

import { imageUrl } from "../engine/assets";

// Pack art is optional, including on partial or older installs. Keep the CSS
// underneath until each image actually loads. These are names in the manifest,
// never paths into a particular build (the same pack can be PNG or WebP).
const plates = {
  street: "T0000.tga",
  logo: "T0011.tga",
  highlight: "T0101.tga",
  dialogue: "sys_00001.tga",
  frost: "sys_00000.tga",
  dock: "sys_00010.tga",
  slots: "sys_01010.tga",
};

export function installInterfaceArt(app: HTMLElement): void {
  for (const [name, id] of Object.entries(plates)) {
    const url = imageUrl(id);
    if (!url) continue;
    const image = new Image();
    image.onload = () => {
      // image.src is absolute even when the stylesheet and manifest live
      // in different directories. Quote URL data as a single CSS string.
      app.style.setProperty(`--art-${name}`, `url(${JSON.stringify(image.src)})`);
      if (name === "logo" || name === "dock") app.classList.add(`has-${name}`);
    };
    image.src = url;
  }
}

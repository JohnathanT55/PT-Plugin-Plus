import { h, type FunctionalComponent } from "vue";
import { createVuetify, type IconProps } from "vuetify";
import { aliases, mdi as mdiSvg } from "vuetify/iconsets/mdi-svg";
import { en, zhHans } from "vuetify/locale";

import { VColorInput } from "vuetify/labs/VColorInput";
import { mdiIconMap } from "virtual:ptpp-mdi-icons";

import { type TLangCode } from "./i18n.ts";

export const vuetifyLangMap: Record<TLangCode, string> = {
  en: "en",
  zh_CN: "zhHans",
};

const MdiLookupIcon: FunctionalComponent<IconProps> = (props, ctx) => {
  let resolved = props.icon;
  let extraClasses: string[] | undefined;
  if (typeof resolved === "string" && resolved.includes("mdi-")) {
    const tokens = resolved.trim().split(/\s+/);
    const iconToken = tokens.find((token) => token.startsWith("mdi-") && token in mdiIconMap) ?? tokens[0];
    const mapped = mdiIconMap[iconToken];
    if (!mapped && iconToken.startsWith("mdi-")) {
      console.warn(`[PTPP] Missing @mdi/js SVG mapping for icon "${iconToken}"`);
    }
    resolved = mapped ?? iconToken;
    const modifiers = tokens.filter((token) => token !== iconToken);
    if (modifiers.length > 0) {
      extraClasses = modifiers;
    }
  }
  return h(
    mdiSvg.component as FunctionalComponent<IconProps>,
    extraClasses ? { ...props, icon: resolved, class: [ctx.attrs.class, ...extraClasses] } : { ...props, icon: resolved },
  );
};

export const vuetifyInstance = createVuetify({
  icons: {
    defaultSet: "mdi",
    aliases,
    sets: {
      mdi: {
        component: MdiLookupIcon,
      },
      svg: mdiSvg,
    },
  },
  locale: {
    locale: "zhHans",
    fallback: "en",
    messages: { zhHans, en },
  },
  components: {
    VColorInput,
  },
});

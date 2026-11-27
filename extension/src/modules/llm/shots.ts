/**
 * LLM 打分的 few-shot 样例（来自 2026-11-26 真实提报记录校准，勿随意改动）。
 * 4 组覆盖：宽主题装饰（圣诞）、功能型灯串（USB+遥控+8模式）、跨节庆（亡灵节）、具体品类（马形皮纳塔）。
 */

export interface ShotItem {
  title: string;
  score: number;
  reason: string;
}

export interface ShotExample {
  opp: { title: string; keywords: string; cat: string; requiredCat?: string };
  requiredType: string;
  requiredAttrs: string;
  items: ShotItem[];
}

export const OPPORTUNITY_SHOTS: ShotExample[] = [
  {
    opp: {
      title: "christmas decoration",
      keywords: "christmas,decoration",
      cat: "家居用品 > 节日和派对用品 > 节日装饰",
      requiredCat: "家居用品 > 节日和派对用品 > 节日装饰",
    },
    requiredType: "decoración temática",
    requiredAttrs: "festividad: Navidad",
    items: [
      { title: "Camino de Mesa Bohemio de Gasa con Textura Arrugada, Decoración Elegante para Bodas, Fiestas, Banquetes y Comedor,Bohemio Verde Camino De Mesa Camino de Mesa Sólido", score: 25, reason: "prenda o producto sin tema navideño" },
      { title: "20 Piezas de Adornos Navideños Transparentes Tipo Cristal, Copos de Nieve y Estrellas de Acrílico para Colgar en el Árbol de Navidad, Diseños Surtidos para Decoración del Hogar y Fiestas (No Incluye Cordones) Transparent Acrylic Snowflake Decorations", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Bayas Rojas Artificiales Navideñas Paquetes de 30/70 tallos de bayas rojas, bayas de laurel artificiales para decoración de árboles de Navidad, manualidades y decoraciones festivas para las fiestas y el hogar", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Gorro Navideño Tejido con Luces LED de Colores, Gorro de Invierno para Jóvenes y Adultos, Ideal para Fiestas, Celebraciones y Regalos de Navidad,Gotas", score: 25, reason: "prenda o producto sin tema navideño" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Falda Navideña Felpa 3D Cubrebase de Peluche para Árbol de Navidad, Falda Navideña 3D con Textura en Relieve, Decoración Elegante para el Hogar Lentejuelas Arbol Tejida Plegable", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "adorno/luz/textil decorativo navideño" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Alambre de Cobre, 1 a 20 Metros, de Pilas o USB, Luces Decorativas para Navidad, Regalos, Flores, Bodas, Fiestas y Hogar Cascada Blanca Cálida", score: 92, reason: "adorno/luz/textil decorativo navideño" },
    ],
  },
  {
    opp: {
      title: "USB 8 Mode Remote Fairy Lights",
      keywords: "USB,8,Mode,Remote,Fairy,Lights",
      cat: "家居用品 > 节日和派对用品 > 节日装饰",
      requiredCat: "家居用品 > 节日和派对用品 > 节日装饰",
    },
    requiredType: "luces LED de cobre",
    requiredAttrs: "USB + control remoto + 8 modos",
    items: [
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Alambre de Cobre, 1 a 20 Metros, de Pilas o USB, Luces Decorativas para Navidad, Regalos, Flores, Bodas, Fiestas y Hogar Cascada Blanca Cálida", score: 25, reason: "sin control remoto ni 8 modos" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "luces de cobre con remoto y 8 modos" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "luces de cobre con remoto y 8 modos" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "luces de cobre con remoto y 8 modos" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 25, reason: "sin control remoto ni 8 modos" },
    ],
  },
  {
    opp: {
      title: "día de muertos decoración",
      keywords: "",
      cat: "家居用品 > 节日和派对用品 > 节日装饰",
      requiredCat: "家居用品 > 节日和派对用品 > 节日装饰",
    },
    requiredType: "decoración temática",
    requiredAttrs: "festividad: Día de Muertos",
    items: [
      { title: "Falda Navideña Felpa 3D Cubrebase de Peluche para Árbol de Navidad, Falda Navideña 3D con Textura en Relieve, Decoración Elegante para el Hogar Lentejuelas Arbol Tejida Plegable", score: 25, reason: "no corresponde a la festividad" },
      { title: "Bayas Rojas Artificiales Navideñas Paquetes de 30/70 tallos de bayas rojas, bayas de laurel artificiales para decoración de árboles de Navidad, manualidades y decoraciones festivas para las fiestas y el hogar", score: 25, reason: "no corresponde a la festividad" },
      { title: "Camino de Mesa Bohemio de Gasa con Textura Arrugada, Decoración Elegante para Bodas, Fiestas, Banquetes y Comedor,Bohemio Verde Camino De Mesa Camino de Mesa Sólido", score: 92, reason: "decoración admitida para tema amplio" },
      { title: "20 Piezas de Adornos Navideños Transparentes Tipo Cristal, Copos de Nieve y Estrellas de Acrílico para Colgar en el Árbol de Navidad, Diseños Surtidos para Decoración del Hogar y Fiestas (No Incluye Cordones) Transparent Acrylic Snowflake Decorations", score: 25, reason: "no corresponde a la festividad" },
      { title: "Gorro Navideño Tejido con Luces LED de Colores, Gorro de Invierno para Jóvenes y Adultos, Ideal para Fiestas, Celebraciones y Regalos de Navidad,Gotas", score: 25, reason: "no corresponde a la festividad" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "decoración admitida para tema amplio" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 25, reason: "no corresponde a la festividad" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 25, reason: "no corresponde a la festividad" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "decoración admitida para tema amplio" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Alambre de Cobre, 1 a 20 Metros, de Pilas o USB, Luces Decorativas para Navidad, Regalos, Flores, Bodas, Fiestas y Hogar Cascada Blanca Cálida", score: 25, reason: "no corresponde a la festividad" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 92, reason: "decoración admitida para tema amplio" },
    ],
  },
  {
    opp: {
      title: "piñata de caballo",
      keywords: "",
      cat: "家居用品 > 节日和派对用品 > 节日装饰",
      requiredCat: "家居用品 > 节日和派对用品 > 节日装饰",
    },
    requiredType: "piñata de caballo",
    requiredAttrs: "forma: caballo",
    items: [
      { title: "Bayas Rojas Artificiales Navideñas Paquetes de 30/70 tallos de bayas rojas, bayas de laurel artificiales para decoración de árboles de Navidad, manualidades y decoraciones festivas para las fiestas y el hogar", score: 25, reason: "no es piñata de caballo" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 25, reason: "no es piñata de caballo" },
      { title: "Camino de Mesa Bohemio de Gasa con Textura Arrugada, Decoración Elegante para Bodas, Fiestas, Banquetes y Comedor,Bohemio Verde Camino De Mesa Camino de Mesa Sólido", score: 25, reason: "no es piñata de caballo" },
      { title: "20 Piezas de Adornos Navideños Transparentes Tipo Cristal, Copos de Nieve y Estrellas de Acrílico para Colgar en el Árbol de Navidad, Diseños Surtidos para Decoración del Hogar y Fiestas (No Incluye Cordones) Transparent Acrylic Snowflake Decorations", score: 25, reason: "no es piñata de caballo" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 25, reason: "no es piñata de caballo" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 25, reason: "no es piñata de caballo" },
      { title: "Falda Navideña Felpa 3D Cubrebase de Peluche para Árbol de Navidad, Falda Navideña 3D con Textura en Relieve, Decoración Elegante para el Hogar Lentejuelas Arbol Tejida Plegable", score: 25, reason: "no es piñata de caballo" },
      { title: "Gorro Navideño Tejido con Luces LED de Colores, Gorro de Invierno para Jóvenes y Adultos, Ideal para Fiestas, Celebraciones y Regalos de Navidad,Gotas", score: 25, reason: "no es piñata de caballo" },
      { title: "Luces Hadas Alambre Cobre Caja LED pequeña con luces de cobre, luz fija y parpadeante, para regalos, flores, cumpleaños y decoración navideña Luces de Cascada Blanca Cálida Cobre Hilo LED String Lights", score: 25, reason: "no es piñata de caballo" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Cobre con Control Remoto, 8 Modos, IP65, de Pilas y USB, 2-30 m, Decoración para Interior y Exterior Luces de Cascada Blanca Cálida Mode Remote Fairy", score: 25, reason: "no es piñata de caballo" },
      { title: "Cobre Hilo LED String Lights Serie de Luces LED de Alambre de Cobre, 1 a 20 Metros, de Pilas o USB, Luces Decorativas para Navidad, Regalos, Flores, Bodas, Fiestas y Hogar Cascada Blanca Cálida", score: 25, reason: "no es piñata de caballo" },
    ],
  },
];

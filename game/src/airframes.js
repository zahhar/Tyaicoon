// Dimensions in metres, angles in degrees. See docs/AIRFRAME-SOURCES.md.
const sources = {
  a319: 'https://www.airbus.com/sites/default/files/2023-05/Airbus-techdata-AC-A319_0523.pdf',
  a320: 'https://www.airbus.com/sites/default/files/2023-05/Airbus-techdata-AC-A320_0523.pdf',
  a321: 'https://www.airbus.com/sites/g/files/jlcbta136/files/2023-05/Airbus-techdata-AC-A321_0523.pdf',
  b738: 'https://www.boeing.com/commercial/737ng/737-next-generation-design-highlights',
  b38m: 'https://www.boeing.com/commercial/737max.html',
  bcs3: 'https://mediaassets.airbus.com/pm_38_945_945825-4xwkn1oo4y.pdf?fileName=a220-aircraft-characteristics-publication-acp-oct-2026.pdf#page=114',
  e190: 'https://embraer.com/media/jwsj1u1u/e190apm_apm_190-1.pdf',
  e195: 'https://www.easa.europa.eu/en/downloads/7382/en#page=25',
  at76: 'https://www.atr-aircraft.com/wp-content/uploads/2020/07/Factsheets_-_ATR_72-600.pdf',
  dh8d: 'https://dehavilland.com/wp-content/uploads/2025/01/DHC_Dash8_SpecSheet_v9_DIGITAL.pdf',
  crj9: 'https://www.mhi.com/business/products-services/aviation/aircraft-aftermarket-service/crj',
  a333: 'https://www.aircraft.airbus.com/en/aircraft/a330/a330-300',
  c25c: 'https://txtav.com/-/media/cessna/files/product-cards/citation/citation_cj4_gen2_product_card.ashx',
  c172: 'https://cessna.txtav.com/-/media/cessna/files/product-cards/piston/skyhawk_product_card.pdf',
  r44: 'https://robinsonstrapistorprod.blob.core.windows.net/uploads/assets/RH_R44_US_Digital_Corporate_Brochure_Feb_2026_ccbba8103c.pdf'
};

// The source supplies the overall dimensions. Other values are modelling
// estimates unless listed in observed. Diameter means maximum fuselage width.
function frame(type, name, source, dimensions, shape, gear, engine, windows, observed = [], derived = []) {
  const [length, diameter, span, height] = dimensions;
  const [sweep, dihedral, engines, mount, tail, winglet] = shape;
  const [noseGear, mainGear, track] = gear;
  const [engineStation, engineOffset, engineDiameter, propDiameter = 0] = engine;
  const observedFields = [...new Set(['length', 'span', 'height', 'engines', ...observed])];
  return { type, name, length, diameter, span, height, sweep, dihedral,
    engines, mount, tail, winglet, noseGear, mainGear, track, engineStation,
    engineOffset, engineDiameter, propDiameter, windows,
    provenance: { url: sources[source], date: '2026-12-20',
      observed: observedFields,
      derived,
      supportingUrls: source === 'at76' ? ['https://www.aviation.govt.nz/assets/rules/advisory-circulars/AC139-04.pdf#page=25']
        : source === 'dh8d' ? ['https://dehavillandportal.com/assets/public-documents/D8400-APM.pdf'] : [],
      estimated: ['diameter', 'sweep', 'dihedral', 'noseGear', 'mainGear', 'track',
        'engineStation', 'engineOffset', 'engineDiameter', 'propDiameter', 'windows']
        .filter(field => !observedFields.includes(field) && !derived.includes(field)) } };
}

const airbus = (type, name, source, length, span, winglet, mainGear, windows) =>
  frame(type, name, source, [length, 3.95, span, 11.76],
    [25, 5, 2, 'wing', 'conventional', winglet],
    [5.07 / length, mainGear / length, 7.59],
    [(mainGear-4.9)/length, 5.9, 2.1], windows, ['diameter', 'track']);
export const airframes = {
  A319: airbus('A319', 'Airbus A319', 'a319', 33.84, 34.1, 'fence', 16.11, 24),
  A320: airbus('A320', 'Airbus A320', 'a320', 37.57, 34.1, 'fence', 17.71, 30),
  A321: airbus('A321', 'Airbus A321', 'a321', 44.51, 34.1, 'fence', 21.97, 40),
  A319S: airbus('A319S', 'Airbus A319 Sharklet', 'a319', 33.84, 35.8, 'sharklet', 16.11, 24),
  A320S: airbus('A320S', 'Airbus A320 Sharklet', 'a320', 37.57, 35.8, 'sharklet', 17.71, 30),
  A321S: airbus('A321S', 'Airbus A321 Sharklet', 'a321', 44.51, 35.8, 'sharklet', 21.97, 40),
  B738: frame('B738', 'Boeing 737-800', 'b738', [39.5, 3.76, 35.8, 12.5],
    [25, 6, 2, 'wing', 'conventional', 'blended'], [0.09, 0.46, 5.72],
    [.318, 5.2, 1.95], 32),
  B38M: frame('B38M', 'Boeing 737 MAX 8', 'b38m', [39.5, 3.76, 35.9, 12.3],
    [25, 6, 2, 'wing', 'conventional', 'split'], [0.09, 0.46, 5.72],
    [.311, 5.2, 2.15], 32),
  BCS3: frame('BCS3', 'Airbus A220-300', 'bcs3', [38.7, 3.5052, 35.1, 11.73],
    [28, 4, 2, 'wing', 'conventional', 'blended'], [3.3883/38.7, (3.3883+15.306)/38.7, 6.731],
    [12.1666/38.7, 5.44195, 2.4765], 33, ['diameter', 'track'],
    ['noseGear', 'mainGear', 'engineStation', 'engineOffset', 'engineDiameter']),
  E190: frame('E190', 'Embraer 190', 'e190', [36.24, 3.01, 28.72, 10.57],
    [23, 5, 2, 'wing', 'conventional', 'blended'], [0.11, 0.46, 5.75],
    [.372, 4.7, 1.75], 25, ['diameter']),
  E195: frame('E195', 'Embraer 195', 'e195', [38.66, 3.01, 28.72, 10.57],
    [23, 5, 2, 'wing', 'conventional', 'blended'], [0.1, 0.46, 5.75],
    [.372, 4.7, 1.75], 29),
  AT76: frame('AT76', 'ATR 72-600', 'at76', [27.17, 2.86, 27.05, 7.65],
    [0, 0, 2, 'prop', 't', 'none'], [3.2 / 27.17, 13.97 / 27.17, 4.1],
    [0.302, 8.10/2, 1.1, 3.93], 23, ['diameter', 'track', 'propDiameter'], ['engineOffset']),
  DH8D: frame('DH8D', 'Dash 8-400', 'dh8d', [32.83, 2.69, 28.42, 8.34],
    [0, 2, 2, 'prop', 't', 'none'], [0.11, 0.536, 8.9],
    [0.32, 4.5, 1.2, 4.11], 29, ['diameter']),
  CRJ9: frame('CRJ9', 'CRJ900', 'crj9', [36.2, 2.69, 24.9, 7.5],
    [25, 3, 2, 'rear', 't', 'sharklet'], [0.12, 0.46, 4.5],
    [0.77, 2.2, 1.55], 27),
  A333: frame('A333', 'Airbus A330-300', 'a333', [63.66, 5.64, 60.3, 16.79],
    [30, 5, 2, 'wing', 'conventional', 'fence'], [0.08, 0.48, 10.68],
    [.373, 11, 3.2], 53, ['diameter', 'track']),
  C25C: frame('C25C', 'Cessna Citation CJ4', 'c25c', [16.26, 1.7, 15.49, 4.69],
    [12.5, 3, 2, 'rear', 't', 'blended'], [0.12, 0.52, 3.76],
    [0.73, 1.4, 0.8], 7),
  C172: frame('C172', 'Cessna 172 Skyhawk', 'c172', [8.28, 1.07, 11, 2.72],
    [0, 1, 1, 'nose', 'conventional', 'none'], [0.18, 0.43, 2.7],
    [0.06, 0, 0.8, 1.93], 2),
  R44: frame('R44', 'Robinson R44', 'r44', [8.97, 1.4, 10.06, 3.28],
    [0, 0, 1, 'rotor', 'conventional', 'none'], [0.25, 0.6, 1.8],
    [0.4, 0, 0, 10.06], 0, ['span', 'propDiameter'])
};

// SPDX-License-Identifier: GPL-3.0-or-later
// Explicit model aliases shared by rendering and flight performance.
export const aircraftAliases = Object.fromEntries([
  ['A319', 'A318'],
  ['A319S', 'A19N'],
  ['A320S', 'A20N'],
  ['A321S', 'A21N', 'A321NX'],
  ['BCS3', 'BCS1', 'A221', 'A223'],
  ['B738', 'B733', 'B734', 'B735', 'B737', 'B736', 'B739', 'B73H'],
  ['B38M', 'B37M', 'B39M', 'B3XM'],
  ['A321', 'B752', 'B753', 'B757'],
  ['A333', 'A306', 'A310', 'A343', 'A346', 'A388', 'B744', 'B748', 'B762', 'A332', 'A339', 'A338', 'A359', 'A35K', 'B763', 'B764', 'B772', 'B773', 'B77W', 'B788', 'B789', 'B78X'],
  ['E190', 'E170', 'E175', 'E290', 'E75L', 'E75S'],
  ['E195', 'E295'],
  ['AT76', 'AT42', 'AT43', 'AT45', 'AT46', 'AT72', 'AT75', 'AT73', 'ATR72'],
  ['DH8D', 'DH8A', 'DH8B', 'DH8C', 'Q400', 'DHC8'],
  ['CRJ9', 'CRJ1', 'CRJ2', 'CRJ7', 'CRJX', 'B712'],
  ['C25C', 'C25A', 'C25B', 'C25M', 'C56X', 'C680', 'C68A'],
  ['C172', 'C152', 'C150', 'C182', 'C182T'],
  ['R44', 'R22', 'R66', 'EC135', 'H135']
].flatMap(([target, ...keys]) => keys.map(key => [key, target])));

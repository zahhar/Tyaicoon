[out:xml][timeout:25][bbox:47.6912,8.63,47.7002,8.643];
(
  node[amenity]; node[natural]; node[highway]; node[public_transport];
  node[historic]; node[tourism=artwork]; node[shop];
  way[building]; way[highway]; way[landuse]; way[leisure]; way[amenity];
  way[natural=water]; way[waterway]; way[public_transport]; way[shop];
  relation[type=multipolygon][building];
  relation[type=multipolygon][natural=water];
  relation[type=multipolygon][waterway=riverbank];
  relation[type=multipolygon][landuse=reservoir];
  nwr[amenity=ferry_terminal]; nwr[man_made=pier];
);
(._;>;);
out;

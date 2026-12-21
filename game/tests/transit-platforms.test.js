import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransitLookup} from '../src/hud/transit-lookup.js';

const data = {
  stops: {a:['Pier',0,0], b:['Pier',0,.0001]},
  patterns: [{shape:'1', stops:['a','b']}, {shape:'2', stops:['b','a']}],
  trips: [['west','W','bus','Bay',0,[120,120,150,150]], ['east','E','bus','City',1,[125,125,155,155]]],
};
const platform = (id, gtfsId) => ({id, properties:{name:'Pier',gtfsId}, geometry:{type:'Point',coordinates:[0,0]}});

test('a dated platform resolves both ways even when the other side is closer', () => {
  const lookup = createTransitLookup({...data, platformStops:{north:'a',south:'b'}});
  const north = platform('north'), south = platform('south');
  assert.equal(lookup.platformForStop('b',[north,south]), south);
  assert.equal(lookup.platformForStop('b',[north]), null);
  assert.equal(lookup.platformStop(platform('unresolved')), null);
  const id = lookup.platformStop(north);
  assert.equal(id,'a');
  assert.deepEqual(lookup.atStop('Pier',0,0,100,4,id).next.map(d=>d.tripId),['west']);
  assert.equal(lookup.atStop('Pier',0,0,100,4,'missing').next.length,0);
});
test('legacy tiles prefer an explicit stop and reject the opposite platform', () => {
  const lookup = createTransitLookup(data);
  const wrong = platform('one','b'), right = platform('two','a'), unnamed = platform('three');
  assert.equal(lookup.platformForStop('a',[wrong]),null);
  assert.equal(lookup.platformForStop('a',[wrong,unnamed,right]),right);
  assert.equal(lookup.platformForStop('b',[unnamed]),unnamed);
});

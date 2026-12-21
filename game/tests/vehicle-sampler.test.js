// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import * as THREE from 'three';
import {sampleGeometry, overlapParticipant} from '../scripts/lib/vehicle-geometry.mjs';

test('serialized sampler handles display lanes and routing lanes', () => {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  const group = new THREE.Group();
  group.name = 'Road traffic 1';
  scene.add(group);
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 1);
  mesh.name = 'paint';
  group.add(mesh);
  group.userData.inspectMoving = () => ({read: () => ({id:'traffic-car'})});
  const lane = {from:1,to:2,way:3};
  const traffic = {simulation:{net:{lanes:new Map([['lane',lane]])}},
    seconds:()=>10,snapshot:()=>[{id:'car',lane:'lane'}]};
  const context = {window:{__viewer:{debug:{scene,camera,THREE,traffic}}},
    document:{getElementById:()=>null}};
  const sample = runInNewContext('(' + sampleGeometry.toString() + ')({})', context);
  assert.equal(sample.vehicles.length, 1);
  assert.equal(JSON.stringify(sample.vehicles[0].laneContext.next), '[]');
  lane.next = [{lane:{id:4},turn:'left'}];
  assert.equal(JSON.stringify(runInNewContext('(' + sampleGeometry.toString() + ')({})', context)
    .vehicles[0].laneContext.next), '[[4,"left"]]');
});

test('far transit keeps the complete trip ID in a serialized sample', () => {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 1);
  mesh.name = 'Far road traffic bus';
  mesh.userData.inspectMoving = () => ({read: () => ({id:'trip-A10-01',properties:{kind:'bus'}})});
  scene.add(mesh);
  const traffic = {simulation:{net:{lanes:new Map()}}, seconds:()=>10,snapshot:()=>[]};
  const context = {window:{__viewer:{debug:{scene,camera,THREE,traffic}}},
    document:{getElementById:()=>null}};
  const sample = runInNewContext('(' + sampleGeometry.toString() + ')({})', context);
  assert.equal(sample.vehicles[0].id, 'A10-01');
  assert.equal(sample.vehicles[0].type, 'transit');
  assert.equal(sample.vehicles[0].mode, 'bus');
});

test('overlap reports retain bounded geometry and metadata', () => {
  const points = Array.from({length:8}, (_,i)=>[i+.123456, 0, 1]);
  const participant = overlapParticipant({id:'car',type:'road',x:1,y:2,z:3,dx:1,dz:0,
    lane:'L',deck:'D',turn:'left',speed:2,sections:Array(6).fill(points)});
  assert.equal(participant.sections.length, 4);
  assert.equal(participant.sectionCount, 6);
  assert.equal(participant.sections[0][0][0], .123);
  assert.equal(participant.deck, 'D');
  assert.equal(participant.turn, 'left');
});

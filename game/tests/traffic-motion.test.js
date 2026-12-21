import assert from 'node:assert/strict';
import test from 'node:test';
import {Object3D, PerspectiveCamera, Vector3, InstancedBufferAttribute} from 'three';
import {CarMotion, trafficWedge, uploadInstances} from '../src/traffic-motion.js';

test('street motion follows stable IDs between samples without extrapolation', () => {
  const pose = new CarMotion(), car = new Object3D(), shown = new Object3D();
  car.rotation.y = Math.PI - .1;
  assert.equal(pose.push(car, 0, 100, false), false);
  car.position.set(1, .2, -2);
  car.rotation.y = -Math.PI + .1;
  assert.ok(pose.push(car, 40, 100.04, true));
  pose.sample(40, shown);
  assert.deepEqual(shown.position.toArray(), [0,0,0]);
  pose.sample(60, shown);
  assert.deepEqual(shown.position.toArray(), [.5,.1,-1]);
  assert.ok(Math.abs(Math.abs(shown.quaternion.y) - 1) < 1e-8);
  pose.sample(125, shown);
  assert.ok(shown.position.equals(car.position));
  car.position.x++;
  assert.equal(pose.push(car, 80, 100.04, true), false); // pause
  assert.equal(pose.push(car, 120, 10, true), false); // seek
  car.position.z += 50;
  assert.equal(pose.push(car, 160, 10.04, true), false); // discontinuity
  car.position.x++;
  assert.equal(pose.push(car, 460, 10.08, true), false); // late frame
  car.position.x++;
  assert.equal(pose.push(car, 500, 10.12, false), false); // changed detail level
});

test('early traffic culling preserves every padded screen edge regardless of road elevation', () => {
  const camera = new PerspectiveCamera(42,1.6,.1,6000);
  camera.position.set(2010,75,-5200);
  for (const aspect of [.6,1,1.8,3]) for (const tilt of [0,.45,1.1,1.5]) for(const yaw of [-2.4,.15,1.5]) {
    camera.aspect=aspect;
    camera.updateProjectionMatrix();
    camera.rotation.set(-tilt,yaw,.02,'YXZ');
    camera.updateMatrixWorld(true);
    const visible=trafficWedge(camera,1.12);
    const behind = camera.getWorldDirection(new Vector3()).multiplyScalar(-100).add(camera.position);
    if (tilt===0) assert.equal(visible(behind.x,behind.z), false);
    if (tilt===1.5) assert.equal(visible, null);
    if (!visible) continue;
    for (const x of [-1.12,-.2,0,1.12]) for (const y of [-1.12,.4,1.12]) for (const z of [-1,0,.95,.99995]) {
      const point = new Vector3(x,y,z).unproject(camera);
      assert.ok(visible(point.x,point.z));
    }
  }
});

test('instancing uploads only the current prefix after several skipped draws', () => {
  const matrices=new InstancedBufferAttribute(new Float32Array(16*64),16);
  uploadInstances(matrices,60);
  uploadInstances(matrices,0);
  uploadInstances(matrices,3);
  assert.equal(matrices.version,2);
  assert.deepEqual(matrices.updateRanges,[{start:0,count:48}]);
});

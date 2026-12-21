import * as T from 'three';

const paintMaterial = () => new T.MeshLambertMaterial({vertexColors:true, emissive:0x16121a});
const inkMaterial = map => new T.MeshBasicMaterial({map,alphaTest:.32,side:T.DoubleSide});

// Keep both programs available even after the last nearby discovery leaves
// the scene. The templates have no geometry or lettering to upload.
export function miniatureTemplate() {
  const root = new T.Group();
  const map = new T.Texture();
  map.colorSpace = T.SRGBColorSpace;
  root.add(new T.Mesh(new T.BufferGeometry(), paintMaterial()), new T.Mesh(new T.BufferGeometry(), inkMaterial(map)));
  return root;
}

// Batch each independently animated part into one coloured mesh. Only lettering needs a texture.
export function miniature(recipe) {
  const root = new T.Group(), motion = [], resources = new Set();
  const material = paintMaterial();
  resources.add(material);
  function build(parent, draw) {
    const positions = [], normals = [], colors = [];
    function solid(shape, x,y,z, tint, a=0,b=0,c=0, quaternion) {
      const q = quaternion ?? new T.Quaternion().setFromEuler(new T.Euler(a,b,c));
      shape.applyQuaternion(q);
      shape.translate(x,y,z);
      const color = new T.Color(tint);
      const {position, normal} = shape.attributes;
      for (let i=0, n=shape.index?.count ?? position.count;i<n;i++) {
        const j=shape.index ? shape.index.getX(i) : i;
        positions.push(position.getX(j),position.getY(j),position.getZ(j));
        normals.push(normal.getX(j),normal.getY(j),normal.getZ(j));
        colors.push(color.r,color.g,color.b);
      }
      shape.dispose();
    }
    const api = {
      box(x,y,z,w,h,d,...paint) { solid(new T.BoxGeometry(w,h,d),x,y,z,...paint); },
      ball(x,y,z,a,b,c,...paint) { solid(new T.SphereGeometry(1,12,8).scale(a,b,c),x,y,z,...paint); },
      cyl(x,y,z,top,bottom,h,...paint) { solid(new T.CylinderGeometry(top,bottom,h,16),x,y,z,...paint); },
      ring(x,y,z,r,t,...paint) { solid(new T.TorusGeometry(r,t,6,r>8?64:24),x,y,z,...paint); },
      rod(a,b,r,color) {
        const v=new T.Vector3(...a), end=new T.Vector3(...b), axis=end.clone().sub(v);
        const mid=v.lerp(end,.5), length=axis.length();
        if (!length) return;
        const q=new T.Quaternion().setFromUnitVectors(new T.Vector3(0,1,0),axis.normalize());
        solid(new T.CylinderGeometry(r,r,length,8),mid.x,mid.y,mid.z,color,0,0,0,q);
      },
      text(label,x,y,z,w,h,color,rx=0,ry=0,rz=0) {
        const canvas=document.createElement('canvas');
        canvas.width=512;
        canvas.height=Math.min(256,Math.max(64,Math.round(512*h/w)));
        const ctx=canvas.getContext('2d');
        ctx.font='900 '+canvas.height*.95+'px sans-serif';
        ctx.textAlign='center';
        ctx.textBaseline='middle';
        ctx.fillStyle=color;
        ctx.fillText(label,256,canvas.height*.54,502);
        const map=new T.CanvasTexture(canvas);
        map.colorSpace=T.SRGBColorSpace;
        const ink=inkMaterial(map);
        const plane=new T.PlaneGeometry(w,h);
        for (const resource of [map,ink,plane]) resources.add(resource);
        const sign=new T.Mesh(plane,ink);
        sign.rotation.set(rx,ry,rz);
        sign.position.set(x,y,z);
        parent.add(sign);
      },
      part(x,y,z,drawPart,update) {
        const pivot=new T.Group();
        pivot.position.set(x,y,z);
        parent.add(pivot);
        build(pivot,drawPart);
        if (update) motion.push(t=>update(pivot,t));
      },
    };
    draw(api);
    if (!positions.length) return;
    const geometry=new T.BufferGeometry();
    for (const [name,data] of [['position',positions],['normal',normals],['color',colors]]) {
      geometry.setAttribute(name,new T.Float32BufferAttribute(data,3));
    }
    resources.add(geometry);
    parent.add(new T.Mesh(geometry,material));
  }
  build(root,recipe);
  const pose=t=>{ for(const fn of motion) fn(t); };
  pose(0);
  return {root,pose,light(night) { material.color.setScalar(night?1.65:1); },dispose() {
    root.removeFromParent();
    for(const resource of resources) resource.dispose();
  }};
}

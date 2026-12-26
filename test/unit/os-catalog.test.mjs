import test from 'node:test'
import assert from 'node:assert/strict'
import { OS_CATALOG, OS_ORDER, imageForKernel, buildDirForKernel } from '../../src/lib/vm/os-catalog.mjs'
test('catalog contains Docker images and no VM cloud disks',()=>{for(const id of OS_ORDER){assert.ok(imageForKernel(id));assert.ok(buildDirForKernel(id));assert.equal(OS_CATALOG[id].kvm,undefined)}})

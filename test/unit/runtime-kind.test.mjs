import test from 'node:test'
import assert from 'node:assert/strict'
import { runtimeKind } from '../../src/lib/vm/runtime-kind.mjs'
test('Docker is the only account runtime',()=>{assert.equal(runtimeKind({}),'docker');assert.equal(runtimeKind({runtime:{type:'docker'}}),'docker');for(const type of ['kvm','qemu','libvirt'])assert.throws(()=>runtimeKind({runtime:{type}}),{code:'unsupported_runtime'})})

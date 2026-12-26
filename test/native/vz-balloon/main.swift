import Foundation
import Virtualization

// No disk, network or shared folders. The serial console reports guest counters.
let config = VZVirtualMachineConfiguration()
let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath:"Image"))
loader.initialRamdiskURL = URL(fileURLWithPath:"initrd.gz")
loader.commandLine = "console=hvc0 rdinit=/init panic=1"
config.bootLoader = loader
config.cpuCount = 2
config.memorySize = 1536*1024*1024
config.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]
let console = Pipe()
let port = VZVirtioConsoleDeviceSerialPortConfiguration()
port.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading:nil,fileHandleForWriting:console.fileHandleForWriting)
config.serialPorts = [port]
config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
try config.validate()
let vm = VZVirtualMachine(configuration:config)
vm.start { result in
  if case .failure(let err) = result { print(err);exit(1) }
  guard let device = vm.memoryBalloonDevices.first as? VZVirtioTraditionalMemoryBalloonDevice else {exit(2)}
  var idle = 0
  var phase = 0
  var buffer = ""
  console.fileHandleForReading.readabilityHandler = { file in
    let bytes = file.availableData
    guard !bytes.isEmpty else { return }
    DispatchQueue.main.async {
      buffer += String(decoding: bytes, as: UTF8.self)
      while let end = buffer.firstIndex(where: {$0.isNewline}) {
        let line = String(buffer[..<end])
        buffer.removeSubrange(...end)
        let fields = line.split(whereSeparator: { $0.isWhitespace })
        guard fields.count == 9, fields[0].hasPrefix("tick="), fields[2] == "MemAvailable:",
              fields[5] == "balloon_inflate", fields[7] == "balloon_deflate",
              let kb = Int(fields[3]), let returned = Int(fields[6]), let restored = Int(fields[8])
        else { continue }
        // Linux counts balloon pages in 4 KiB units. Require real guest feedback,
        // not just the target requested from the hypervisor.
        let pages = 768 * 256
        if phase == 0 && fields[1] == "load=0" && returned == pages && kb < 850*1024 {
          phase = 1
        } else if phase == 1 && fields[1] == "load=384" && restored == pages && kb > 750*1024 {
          phase = 2
        } else if phase == 2 && fields[1] == "load=0" && returned == pages*2 && kb < 850*1024 {
          phase = 3
        }
        idle = kb > 1150*1024 ? idle+1 : 0
        if idle == 3 {device.targetVirtualMachineMemorySize = 768*1024*1024}
        if kb < 400*1024 {device.targetVirtualMachineMemorySize = 1536*1024*1024}
        print(line,"targetMiB=",device.targetVirtualMachineMemorySize/1048576)
      }
    }
  }
  DispatchQueue.main.asyncAfter(deadline:.now() + .seconds(21)) {
    vm.stop { err in exit(err == nil && phase == 3 ? 0 : 3) }
  }
}
dispatchMain()

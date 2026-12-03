import java.io.IOException;
import java.net.ServerSocket;
import java.net.Socket;
import java.rmi.server.RMISocketFactory;
import java.util.concurrent.CountDownLatch;

/** Run the unmodified TLC CLI with local workers and no RMI network endpoint. */
class LocalTLC {
    public static void main(String[] args) throws Exception {
        // In 2.19 even the local fingerprint set extends UnicastRemoteObject.
        RMISocketFactory.setSocketFactory(new RMISocketFactory() {
            @Override public Socket createSocket(String host, int port) throws IOException {
                throw new IOException("Local TLC does not use remote workers");
            }

            @Override public ServerSocket createServerSocket(int port) throws IOException {
                return new ServerSocket() {
                    private final CountDownLatch closed = new CountDownLatch(1);

                    @Override public Socket accept() throws IOException {
                        try {
                            closed.await();
                        } catch (InterruptedException interrupted) {
                            Thread.currentThread().interrupt();
                        }
                        throw new IOException("Local RMI endpoint closed");
                    }

                    @Override public void close() throws IOException {
                        closed.countDown();
                        super.close();
                    }
                };
            }
        });
        tlc2.TLC.main(args);
    }
}

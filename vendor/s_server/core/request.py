class Request:

    def __init__(self, raw_request):

        self.raw_request = raw_request

        self.method = None
        self.path = None
        self.version = None
        self.headers = {}

        # Tells the rest of the server whether parsing succeeded.
        self.valid = False

        self.parse()

    def parse(self):

        try:
            request = self.raw_request.decode("iso-8859-1")

            # HTTP uses CRLF as the line separator.
            lines = request.split("\r\n")

            # No request line at all -> invalid.
            if not lines or not lines[0].strip():
                return

            request_line = lines[0].split()

            # A valid request line has exactly 3 tokens:
            #   METHOD  PATH  HTTP-VERSION
            if len(request_line) != 3:
                return

            self.method = request_line[0].upper()
            self.path = request_line[1]
            self.version = request_line[2]

            for line in lines[1:]:

                if not line:
                    # Empty line = end of headers.
                    break

                if ":" in line:
                    key, value = line.split(":", 1)
                    self.headers[key.strip().lower()] = value.strip()

            # Only mark valid after every step succeeded.
            self.valid = True

        except (UnicodeDecodeError, IndexError):
            # We catch here so a bad request cannot crash the server,
            # but `valid` stays False so the server can respond 400.
            self.valid = False